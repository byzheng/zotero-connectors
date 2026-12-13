import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadBackground() {
	let externalListener;
	let tab = { id: 7, url: 'https://example.com/article', title: 'Article' };
	let sent;
	let resolveSave;
	let saveResponse = new Promise(resolve => resolveSave = resolve);
	const event = { addListener() {} };
	const browser = {
		action: { onClicked: event },
		tabs: {
			onRemoved: event,
			onActivated: event,
			query: async () => [tab],
			get: async id => ({ ...tab, id }),
			sendMessage: async (...args) => {
				sent = args;
				return saveResponse;
			}
		},
		runtime: { getURL: path => `chrome-extension://connector/${path}` },
		webNavigation: { onCommitted: event, onDOMContentLoaded: event }
	};
	const Zotero = {
		isChromium: true,
		isManifestV3: true,
		initDeferred: { promise: Promise.resolve() },
		initGlobal() {},
		logError() {},
		Messaging: { addMessageListener() {} },
		HostPermissions: { checkChromiumActionPermissions: async () => true },
		Prefs: { get: key => key === 'automaticSnapshots' },
		Connector: { isOnline: false },
		getString: key => key
	};
	const context = vm.createContext({
		Zotero, browser,
		chrome: { runtime: { onMessageExternal: { addListener: listener => externalListener = listener } } }
	});
	vm.runInContext(fs.readFileSync(path.join('src', 'browserExt', 'background.js'), 'utf8'), context);
	return {
		Zotero,
		send(request) {
			return new Promise(resolve => {
				assert.equal(externalListener(request, { id: 'other-extension' }, resolve), true);
			});
		},
		getSent: () => sent,
		resolveSave
	};
}

function loadPageSaving() {
	const Zotero = {
		Utilities: { randomString: () => 'session-id' },
		Messaging: { sendMessage() {} },
		ItemTypes: { getImageSrc: name => name },
		getString: key => key,
		logError() {}
	};
	const document = { location: { href: 'https://example.com/' }, contentType: 'text/html' };
	const context = vm.createContext({ Zotero, document });
	vm.runInContext(fs.readFileSync(path.join('src', 'common', 'inject', 'pageSaving.js'), 'utf8'), context);
	return { page: Zotero.PageSaving, Zotero };
}

describe('External save', function() {
	it('waits for the selected translator frame and returns attachment failures', async function() {
		const harness = loadBackground();
		const info = harness.Zotero.Connector_Browser.getTabInfo(42);
		info.translators = [{ translatorID: 'translator' }];
		info.instanceID = 'instance';
		info.translatorFrameId = 3;
		let finished = false;
		const response = harness.send({ action: 'save', tabId: 42 }).then(value => {
			finished = true;
			return value;
		});
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(finished, false);
		assert.equal(harness.getSent()[0], 42);
		assert.equal(harness.getSent()[2].frameId, 3);
		assert.equal(harness.getSent()[1][1].instanceID, 'instance');
		harness.resolveSave({ attachmentFailures: [{ title: 'PDF', error: 'Download failed' }] });
		const result = await response;
		assert.equal(result.status, 'partial');
		assert.equal(result.tabId, 42);
		assert.equal(result.attachmentFailures[0].error, 'Download failed');
		assert.equal(harness.Zotero.Connector_Browser.shouldKeepServiceWorkerAlive(), 0);
	});

	it('uses the active tab and reports invalid requests and messaging errors', async function() {
		const harness = loadBackground();
		const invalid = await harness.send({ action: 'save', tabId: -1 });
		assert.equal(invalid.status, 'error');
		let response = harness.send({ action: 'save' });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(harness.getSent()[0], 7);
		assert.equal(harness.getSent()[2].frameId, 0);
		harness.resolveSave(['error', JSON.stringify({ message: 'Save failed' })]);
		assert.equal((await response).error, 'Save failed');
		assert.equal(harness.Zotero.Connector_Browser.shouldKeepServiceWorkerAlive(), 0);
	});

	it('rejects concurrent saves for the same tab and releases it after completion', async function() {
		const harness = loadBackground();
		const first = harness.send({ action: 'save', tabId: 7 });
		await new Promise(resolve => setImmediate(resolve));
		const second = await harness.send({ action: 'save', tabId: 7 });
		assert.equal(second.status, 'error');
		assert.match(second.error, /already in progress/);
		harness.resolveSave({ attachmentFailures: [] });
		assert.equal((await first).status, 'success');
		assert.equal((await harness.send({ action: 'save', tabId: 7 })).status, 'success');
		assert.equal(harness.Zotero.Connector_Browser.shouldKeepServiceWorkerAlive(), 0);
	});

	it('reports failure when saving an uninjected page fails', async function() {
		const harness = loadBackground();
		harness.Zotero.Connector_Browser.getTabInfo(7).uninjectable = true;
		harness.Zotero.Utilities = {
			saveWithoutProgressWindow: async (tab, frameId, rethrowError) => {
				assert.equal(rethrowError, true);
				throw new Error('Attachment failed');
			}
		};
		const response = await harness.send({ action: 'save', tabId: 7 });
		assert.equal(response.status, 'error');
		assert.equal(response.error, 'Attachment failed');
	});

	it('tracks final attachment failures until the save finishes', async function() {
		const { page } = loadPageSaving();
		let finish;
		page.onTranslate = async (id, options) => {
			page.sessionDetails = { id: 'session', saveOptions: options };
			page._onAttachmentProgress({ id: 1, title: 'PDF' }, false, new Error('Failed'));
			page._onAttachmentProgress({ id: 2, title: 'Snapshot' }, false, new Error('Temporary'));
			page._onAttachmentProgress({ id: 2, title: 'Snapshot' }, 100);
			await new Promise(resolve => finish = resolve);
			return [{}];
		};
		let completed = false;
		let result = page.onExternalSave({ translatorID: 'translator', options: {} }).then(value => {
			completed = true;
			return value;
		});
		await Promise.resolve();
		assert.equal(completed, false);
		finish();
		const response = await result;
		assert.equal(response.attachmentFailures.length, 1);
		assert.equal(response.attachmentFailures[0].title, 'PDF');
		assert.equal(response.attachmentFailures[0].error, 'Failed');
	});

	it('rejects a replaced session rather than reporting success', async function() {
		const { page } = loadPageSaving();
		page.onSaveAsWebpage = async () => {
			page.sessionDetails = { id: 'another-session' };
		};
		await assert.rejects(
			page.onExternalSave({ title: 'Article', options: {} }),
			/save session changed/
		);
	});

	it('reports a failed webpage snapshot as a partial failure', async function() {
		const { page, Zotero } = loadPageSaving();
		Zotero.SingleFile = { retrievePageData: async () => { throw new Error('Snapshot failed'); } };
		page.onSaveAsWebpage = async ([title, options]) => {
			page._initSession('webpageWithSnapshot', options);
			await page._saveSingleFile({}, { sessionID: 'session' });
		};
		const response = await page.onExternalSave({ title: 'Article', options: {} });
		assert.equal(response.attachmentFailures.length, 1);
		assert.equal(response.attachmentFailures[0].error, 'Snapshot failed');
	});

	it('reports translator failures instead of treating them as successful saves', async function() {
		const { page, Zotero } = loadPageSaving();
		Zotero.Inject = { checkActionToServer: async () => true };
		Zotero.debug = () => {};
		Zotero.Promise = { delay: async () => {} };
		page.translators = [{ translatorID: 'translator', label: 'Translator', itemType: 'journalArticle' }];
		page.translateAndSave = async () => { throw new Error('Translation failed'); };
		await assert.rejects(
			page.onExternalSave({ translatorID: 'translator', options: {} }),
			/Translation failed/
		);
	});

	it('reports cancellation instead of claiming a webpage was saved', async function() {
		const { page, Zotero } = loadPageSaving();
		Zotero.Inject = { checkActionToServer: async () => false };
		await assert.rejects(page.onExternalSave({ title: 'Article', options: {} }), /Save was cancelled/);
	});
});

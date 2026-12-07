import BaseModule from "#src/app/base-module.js";
import { getPageScriptContent, safeJsonStringify } from "#src/app/utils.js";
import LiveHooksManager from "#src/app/modules/debugger/live-hooks-manager.js";
import HooksManager from "#src/app/modules/debugger/hooks-manager.js";
class Debugger extends BaseModule {

  run = () => {
    this.activeLiveHooksManager = null;
    this.liveHooks = [];

    this.uiEvents.on("debugger.getParsedScripts", async (data, respond) => {
      let scripts;
      try {
        scripts = await this.withScripts(data.pageId, async (dbg) => dbg.getParsedScripts());
      } catch (e) {
        this.uiEvents.dispatch("Error", `Cannot get sources list: ${e.message}`);
        respond("debugger.getParsedScriptsError");
        return;
      }
      respond("debugger.getParsedScriptsResult", { scripts });
    });

    this.uiEvents.on("debugger.getScriptSource", async (data, respond) => {
      const { pageId, scriptId } = data;
      let source;
      try {
        source = await this.withScripts(pageId, async (dbg) => dbg.getScriptSource(scriptId));
      } catch (e) {
        this.uiEvents.dispatch("Error", `Error fetching script: ${e.message}`);
        return;
      }
      respond("debugger.getScriptSourceResult", {
        scriptId,
        source
      })
    });

    this.uiEvents.on("debugger.disable", async (data, respond) => {
      await this.disableDebugger(data.pageId);
    });


  }

  stop = () => {
    for (const e of this.uiEvents.getRegisteredEvents()) {
      if (e.startsWith("debugger.")) {
        this.uiEvents.off(e);
      }
    }
  }

  // Enables the page debugger just long enough to read its scripts (sources
  // are only available while the debugger is enabled)
  withScripts = async (pageId, fn) => {
    const page = this.pagesManager.get(pageId);
    if (!page) {
      throw new Error(`Page ${pageId} not found`);
    }
    if (page.debugger.isEnabled) {
      throw new Error("the debugger of this page is in use (hooks, Origin Trace or another session): stop it and retry");
    }
    await page.debugger.enable();
    try {
      return await fn(page.debugger);
    } finally {
      await page.debugger.disable();
    }
  };

  destroyLiveHooksManager = async () => {
    if (this.activeLiveHooksManager === null) {
      return;
    }
    await this.activeLiveHooksManager.stop();
    this.activeLiveHooksManager = null;
    this.liveHooks = [];
  }

  addLiveHook = (hookDef) => {
    this.liveHooks.push(hookDef);
  }

  startLiveHooks = async (pageId, events) => {
    if (this.activeLiveHooksManager !== null) {
      throw new Error(`Multiple live hook sessions are not supported`);
    }
    const page = this.pagesManager.get(pageId);
    if (!page) {
      throw new Error(`Page ${pageId} not found`);
    }
    const dbg = page.debugger;
    if (dbg.isEnabled) {
      throw new Error(`Debugger is already in use`);
    }
    this.activeLiveHooksManager = new LiveHooksManager(dbg, events);

    for (const hook of this.liveHooks) {
      this.activeLiveHooksManager.addLiveHook(hook);
    }
    await this.activeLiveHooksManager.start();
  }

  disableDebugger = async (pageId) => {
    const page = this.pagesManager.get(pageId);
    if (this.activeLiveHooksManager) {
      await this.destroyLiveHooksManager();
      return;
    }
    const heapModule = this.modulesManager.getModule("heap");
    if (heapModule.activeBDHS) {
      await heapModule.activeBDHS.abort();
      return;
    }
    await page.debugger.disable();
  }

  addHook = (location, handlers, handleResult) => {
    this.liveHooks.push({ location, handlers, handleResult });
  }

  startHooks = async (pageId, events, options = {}) => {
    // if (this.activeLiveHooksManager !== null) {
    //   throw new Error(`Multiple live hook sessions are not supported`);
    // }
    const page = this.pagesManager.get(pageId);
    if (!page) {
      throw new Error(`Page ${pageId} not found`);
    }
    const dbg = page.debugger;
    if (dbg.isEnabled) {
      throw new Error(`Debugger is already in use`);
    }
    const manager = new HooksManager(dbg, events);
    if (options.armOnLoad) {
      manager.armOnLoad = true;
    }
    try {
      for (const hook of this.liveHooks) {
        manager.addHook(hook);
      }
      this.activeLiveHooksManager = manager;
      await manager.start();
    } catch (e) {
      // Leave a clean state so that a corrected set of hooks can be retried
      if (this.activeLiveHooksManager === manager) {
        try {
          await manager.stop();
        } catch { /* breakpoints may be partially set */ }
        this.activeLiveHooksManager = null;
      }
      this.liveHooks = [];
      throw e;
    }
  }

  step = async (pageId, stepFnc) => {
    const page = this.pagesManager.get(pageId);
    if (!page) {
      throw new Error(`Page ${pageId} not found`);
    }
    const dbg = page.debugger;
    if (!dbg.isEnabled) {
      throw new Error(`Debugger is not enabled`);
    }
    await dbg[stepFnc]();
  }

}

export default Debugger;
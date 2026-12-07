import { tagInternalSource, INTERNAL_SOURCE_URL, escapeRegex } from "#src/common/utils.js";

class Debugger {
  constructor(page, client, pageId, onEnableChange) {
    this.page = page;
    this.client = client;
    this.pageId = pageId;
    this.isEnabled = false;
    this.events = {};
    this.parsedScripts = new Map();
    this.scriptSources = new Map();
    this.onEnableChange = onEnableChange;
  }

  on = (evName, handler) => {
    if (this.isEnabled) {
      throw new Error("Cannot add event handlers while debugger is active");
    }
    this.events[evName] = handler;
  }

  enable = async () => {
    if (this.isEnabled) {
      return;
    }
    this.isEnabled = true;

    const {
      paused: onPaused,
      resumed: onResumed
    } = this.events;

    if (onPaused) {
      await this.client.on("Debugger.paused", async (event) => {
        await onPaused(event);
      });
    }

    if (onResumed) {
      await this.client.on("Debugger.resumed", onResumed);
    }

    await this.attachFrameworkBlackboxer(this.onScriptParsed, { debugLog: true });
    await this.client.send("Debugger.enable");
    if (this.onEnableChange) {
      this.onEnableChange(this.isEnabled);
    }
  }

  onScriptParsed = (event) => {
    // Delete "old" entries (in case of page refresh)
    for (const [k, v] of this.parsedScripts) {
      if (v.hash === event.hash) {
        this.parsedScripts.delete(k);
        break;
      }
    }
    this.parsedScripts.set(event.scriptId, event);
    if (this.events.scriptParsed) {
      this.events.scriptParsed(event);
    }
  }

  getParsedScripts = () => {
    return [...this.parsedScripts.values()];
  }

  // Inline scripts start where their <script> tag is in the document
  getScriptOffset = (scriptId) => {
    const s = this.parsedScripts.get(scriptId);
    return { startLine: s?.startLine || 0, startColumn: s?.startColumn || 0 };
  };

  // Locations are 1-based. CDP locations (and hook locations) are relative to
  // the document, while getScriptSource() returns the script content only.
  toSourceLocation = (scriptId, line, col) => {
    const { startLine, startColumn } = this.getScriptOffset(scriptId);
    return {
      line: line - startLine,
      col: line - 1 === startLine ? col - startColumn : col
    };
  };

  toDocumentLocation = (scriptId, line, col) => {
    const { startLine, startColumn } = this.getScriptOffset(scriptId);
    return {
      line: line + startLine,
      col: line === 1 ? col + startColumn : col
    };
  };

  getScriptUrl = (scriptId) => {
    return this.parsedScripts.get(scriptId)?.url;
  };

  getScriptId = (url) => {
    for (const [k, v] of this.parsedScripts) {
      if (v.url === url) {
        return k;
      }
    }
    return null;
  }

  resume = async () => {
    await this.client.send("Debugger.resume");
  };

  disable = async () => {
    if (this.isEnabled === false) {
      return;
    }
    this.client.removeAllListeners("Debugger.paused");
    this.client.removeAllListeners("Debugger.scriptParsed");
    this.client.removeAllListeners("Debugger.resumed");
    await this.client.send("Debugger.disable");
    this.parsedScripts = new Map();
    this.scriptSources = new Map();
    this.skipAnonymousScripts = false;
    this.isEnabled = false;
    if (this.onEnableChange) {
      this.onEnableChange(this.isEnabled);
    }
  };

  pause = async () => {
    await this.enable();
    await this.client.send("Debugger.pause");
  };

  stepInto = async () => {
    await this.client.send("Debugger.stepInto");
  };

  stepIntoAsync = async () => {
    await this.client.send("Debugger.stepInto", { breakOnAsyncCall: true });
  };

  stepOver = async () => {
    await this.client.send("Debugger.stepOver");
  };

  stepOut = async () => {
    await this.client.send("Debugger.stepOut");
  };

  setBreakpoint = async (scriptId, lineNumber, columnNumber, condition) => {
    const { breakpointId } = await this.client.send("Debugger.setBreakpoint", {
      location: {
        scriptId,
        lineNumber,
        columnNumber
      },
      condition
    });
    return breakpointId;
  };

  setBreakpointByUrl = async (url, lineNumber, columnNumber, condition) => {
    const { breakpointId } = await this.setBreakpointByUrlWithLocations(url, lineNumber, columnNumber, condition);
    return breakpointId;
  }

  setBreakpointByUrlWithLocations = async (url, lineNumber, columnNumber, condition) => {
    await this.enable();
    if (url.startsWith("scriptId://")) {
      const { breakpointId, actualLocation } = await this.client.send("Debugger.setBreakpoint", {
        location: { scriptId: url.slice("scriptId://".length), lineNumber, columnNumber },
        ...(condition ? { condition } : {})
      });
      return { breakpointId, locations: actualLocation ? [actualLocation] : [] };
    }
    const { breakpointId, locations } = await this.client.send("Debugger.setBreakpointByUrl", {
      url, lineNumber, columnNumber,
      ...(condition ? { condition } : {})
    });
    return { breakpointId, locations: locations || [] };
  }

  setBreakpointOnFunctionCall = async (objectId) => {
    const { breakpointId } = await this.client.send("Debugger.setBreakpointOnFunctionCall", {
      objectId
    });
    return breakpointId;
  };

  setBeforeReturnBreakpoint = async (enabled) => {
    await this.client.send(`Debugger.${enabled ? "set" : "remove"}InstrumentationBreakpoint`, {
      "instrumentation": "beforeReturn"
    });
  }

  setBeforeScriptExecutionBreakpoint = async (enabled) => {
    await this.enable();
    await this.client.send(`Debugger.${enabled ? "set" : "remove"}InstrumentationBreakpoint`, {
      "instrumentation": "beforeScriptExecution"
    });
  }

  removeBreakpoint = async (breakpointId) => {
    await this.client.send("Debugger.removeBreakpoint", {
      breakpointId
    });
  }

  setSkipAnonymousScripts = async (enabled) => {
    this.skipAnonymousScripts = enabled;
    if (this._applyBlackboxPatterns) {
      await this._applyBlackboxPatterns();
    } else {
      await this.client.send("Debugger.setBlackboxPatterns", { patterns: [], skipAnonymous: enabled });
    }
  }

  setVariableValue = async (callFrameId, scopeNumber, name, value) => {
    const newValue = await this.evaluateOnCallFrame(callFrameId, `(${value})`);
    await this.client.send("Debugger.setVariableValue", {
      callFrameId,
      scopeNumber,
      variableName: name,
      newValue
    });
  }

  setAsyncCallStackDepth = async (maxDepth) => {
    await this.client.send("Runtime.setAsyncCallStackDepth", { maxDepth });
    await this.client.send("Debugger.setAsyncCallStackDepth", { maxDepth });
  }

  getPossibleBreakpoints = async (scriptId, startLine, startCol, endLine, endCol) => {
    const l = await this.client.send("Debugger.getPossibleBreakpoints", {
      start: {
        scriptId,
        lineNumber: startLine || 0,
        columnNumber: startCol || 0
      },
      end: {
        scriptId,
        lineNumber: endLine || 99999,
        columnNumber: endCol || 99999
      },
      restrictToFunction: false
    });

    return l?.locations;
  }

  getPossibleBreakpointsOnFunction = async (scriptId, startLine, startCol) => {
    const l = await this.client.send("Debugger.getPossibleBreakpoints", {
      start: {
        scriptId,
        lineNumber: startLine,
        columnNumber: startCol
      },
      end: {
        scriptId,
        lineNumber: startLine + 99999,
        // columnNumber: endCol || 99999
      },
      restrictToFunction: true
    });

    return l?.locations;
  }

  setBreakpointOnFirstInstruction = async (scriptId) => {
    const instructions = await this.getPossibleBreakpoints(scriptId);
    if (instructions.length === 0) {
      throw new Error("No instructions found");
    }
    this.setBreakpoint(scriptId, instructions[0].lineNumber, instructions[0].columnNumber);
  }

  setDOMClickBreakpoint = async (enabled) => {
    await this.enable();
    await this.client.send(`DOMDebugger.${enabled ? "set" : "remove"}EventListenerBreakpoint`, {
      eventName: "click",
      targetName: "*"
    });
  };

  getScriptSource = async (scriptId) => {
    let source = this.scriptSources.get(scriptId);
    if (source) {
      return source;
    }
    const { scriptSource } = await this.client.send("Debugger.getScriptSource", {
      scriptId
    });
    this.scriptSources.set(scriptId, scriptSource);
    return scriptSource;
  };

  evaluateOnCallFrame = async (frameId, expression, returnByValue = false) => {
    const res = await this.client.send("Debugger.evaluateOnCallFrame", {
      callFrameId: frameId,
      expression: tagInternalSource(expression),
      returnByValue,
      includeCommandLineAPI: true
    });
    return res?.result;
  }

  setReturnValue = async (frame, expr) => {
    if (typeof expr !== "string") {
      throw new Error("Return Expression must be a string");
    }
    if (!frame.returnValue) {
      return;
    }
    if (!frame.callFrameId) {
      throw new Error("Frame has no callFrameId");
    }

    if (frame.returnValue.subtype === 'promise') {
      throw new Error("setValue on a Promise is not supported");
    }

    const newValue = await this.evaluateOnCallFrame(frame.callFrameId, `(${expr})`);
    await this.client.send("Debugger.setReturnValue", {
      newValue
    });
  }

  attachFrameworkBlackboxer = async (onScriptParsed = null, options = {}) => {
    const client = this.client;
    const DEFAULT_VENDOR_PATTERNS = [
      "react",
      "react-dom",
      "redux",
      "vue",
      "angular",
      "jquery",
      "moment",
      "lodash",
      "immer",
      "rxjs",
      "core-js",
      "regenerator-runtime",
      "polyfill",
      "babel",
      "webpack",
      "vite",
      "rollup",
      "parcel",
      "zone.js"
    ];

    const isVendorUrl = (url, vendorPatterns) => {
      if (!url) return false;
      const lower = url.toLowerCase();
      return vendorPatterns.some((p) => lower.includes(p.toLowerCase()));
    }

    const {
      vendorPatterns = DEFAULT_VENDOR_PATTERNS,
      debugLog = false,
      manualAdd = [],
      manualRemove = []
    } = options;

    const self = this;
    if (self.skipAnonymousScripts === undefined) {
      self.skipAnonymousScripts = false;
    }
    const fileLevelPatterns = new Set();

    async function applyBlackboxPatterns() {
      await client.send("Debugger.setBlackboxPatterns", {
        patterns: Array.from(fileLevelPatterns),
        // Blackbox all anonymous (eval / new Function, URL-less) scripts when
        // requested: V8 skips their `debugger` statements. Defeats anti-debug
        // traps that spam `debugger` from freshly built Function() scripts,
        // without touching the app's own (URL'd) code. Re-applied here on every
        // scriptParsed, so the flag survives the blackboxer's own updates.
        skipAnonymous: self.skipAnonymousScripts
      });
    }
    self._applyBlackboxPatterns = applyBlackboxPatterns;

    client.on("Debugger.scriptParsed", async (script) => {
      const url = script.url;
      if (!url) {
        // URL-less scripts (eval, new Function, dynamically injected code):
        // DevTools shows them as "VM<id>". Expose them with a synthetic URL so
        // they can be listed and hooked. Note: scriptIds change on reload.
        if (onScriptParsed) {
          onScriptParsed({ ...script, url: `scriptId://${script.scriptId}`, blacklisted: false });
        }
        return;
      }
      if (
        url === INTERNAL_SOURCE_URL ||
        url.startsWith("eval") ||
        url.startsWith("extensions::") ||
        url.startsWith("pptr:")
      ) {
        return;
      }

      if (manualRemove.some((pattern) => url.includes(pattern))) {
        if (debugLog) console.log("[MBX] Skipping due to manual remove:", url);
        return;
      }

      let shouldBlackbox = false;
      let blacklisted = false;

      if (manualAdd.some((pattern) => url.includes(pattern))) {
        shouldBlackbox = true;
        if (debugLog) console.log("[MBX] Manual-add vendor:", url);
      }

      if (!shouldBlackbox && isVendorUrl(url, vendorPatterns)) {
        shouldBlackbox = true;
        if (debugLog) console.log("[MBX] Auto vendor:", url);
      }

      if (shouldBlackbox) {

        const pattern = "^" + escapeRegex(url) + "$";
        if (!fileLevelPatterns.has(pattern)) {
          fileLevelPatterns.add(pattern);
          await applyBlackboxPatterns();
          blacklisted = true;
          if (debugLog) console.log("[MBX] Blackboxed:", url);
        }
      }
      if (onScriptParsed) {
        onScriptParsed({ ...script, blacklisted });
      }
    });
  };
}


export default Debugger;
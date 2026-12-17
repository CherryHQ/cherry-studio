export function automationBootstrap(): string {
  return `(() => {
    const call = globalThis.__hostCall, print = globalThis.__print;
    delete globalThis.__hostCall; delete globalThis.__print;
    const silent = new WeakSet();
    const invoke = async (domain, name, args = {}, target) => {
      const response = JSON.parse(await call(domain, JSON.stringify({name, args, target})));
      if (!response.ok) throw Object.assign(new Error(response.error.message), response.error);
      if (response.silent && response.value && typeof response.value === 'object') silent.add(response.value);
      return response.value;
    };
    const tab = target => Object.freeze({
      getAXState: (options = {}) => invoke('browser', 'getAXState', options, target),
      getScreenshot: (options = {}) => invoke('browser', 'getScreenshot', options, target),
      goto: url => invoke('browser', 'goto', {url}, target),
      evaluate: code => invoke('browser', 'evaluate', {code}, target),
      goBack: () => invoke('browser', 'goBack', {}, target),
      goForward: () => invoke('browser', 'goForward', {}, target),
      waitFor: options => invoke('browser', 'waitFor', options, target),
      listWebTools: () => invoke('browser', 'listWebTools', {}, target),
      callWebTool: (toolId, args = {}) => invoke('browser', 'callWebTool', {toolId, args}, target),
      getConsoleMessages: (options = {}) => invoke('browser', 'getConsoleMessages', options, target),
      getNetworkRequests: (options = {}) => invoke('browser', 'getNetworkRequests', options, target),
      click: (ref, options = {}) => invoke('browser', 'click', {...options, ref}, target),
      hover: ref => invoke('browser', 'hover', {ref}, target),
      type: (ref, text, options = {}) => invoke('browser', 'type', {...options, ref, text}, target),
      pressKey: key => invoke('browser', 'pressKey', {key}, target),
      scroll: (pages, ref) => invoke('browser', 'scroll', {pages, ref}, target),
      selectOption: (ref, values) => invoke('browser', 'selectOption', {ref, values}, target),
      find: query => invoke('browser', 'find', query, target),
      handleDialog: options => invoke('browser', 'handleDialog', options, target),
      listSavedCredentials: (options = {}) => invoke('browser', 'listSavedCredentials', options, target),
      fillCredential: options => invoke('browser', 'fillCredential', options, target)
    });
    const queries = (target, operation) => {
      const query = (selector, options = {}) => invoke('computer', operation, {...options, selector}, target);
      const collect = async selector => {
        const rows = [];
        let cursor, total;
        do {
          const page = await query(selector, {cursor, limit: 100, emit: false});
          total ??= page.matchCount;
          if (page.incomplete.length || page.matchCount !== total || total > 1200 ||
              (page.nextCursor && !page.matches.length)) {
            throw new Error('Incomplete control capture. Inspect query coverage or narrow the selector.');
          }
          for (const {role, name, value} of page.matches) rows.push({role, name, value});
          cursor = page.nextCursor;
          if (cursor ? rows.length >= total : rows.length !== total) {
            throw new Error('Missing or inconsistent control pages. Inspect app.query before counting.');
          }
        } while (cursor);
        silent.add(rows);
        return rows;
      };
      return {query, collect};
    };
    const controls = target => ({
      ...queries(target, 'windowQuery'),
      verify: conditions => invoke('computer', 'windowVerify', {conditions}, target),
      waitFor: (conditions, options = {}) => invoke('computer', 'windowWait', {...options, conditions}, target),
      locator: selector => Object.freeze({
        click: (options = {}) => invoke('computer', 'locatorAct', {...options, selector, type: 'click'}, target),
        setValue: (value, options = {}) => invoke('computer', 'locatorAct', {...options, selector, type: 'setValue', value}, target),
        selectText: (text, options = {}) => invoke('computer', 'locatorAct', {...options, selector, type: 'selectText', text}, target),
        performSecondaryAction: (actionId, options = {}) => invoke('computer', 'locatorAct', {...options, selector, type: 'performSecondaryAction', actionId}, target),
        verify: expect => invoke('computer', 'windowVerify', {conditions: [{selector, expect}]}, target),
        waitFor: (expect, options = {}) => invoke('computer', 'windowWait', {...options, conditions: [{selector, expect}]}, target)
      })
    });
    const windowHandle = ({target, search}) => Object.freeze({
      ...(search ? {search: options => invoke('computer', 'windowSearch', options, target)} : {}),
      getActivity: () => invoke('computer','windowActivity',{},target),
      getScreenshot: (options={}) => invoke('computer','windowScreenshot',options,target),
      pressKey: (key,options={}) => invoke('computer','windowInput',{...options,type:'pressKey',key},target),
      typeText: (text,options={}) => invoke('computer','windowInput',{...options,type:'typeText',text},target),
      scroll: (direction,pages) => invoke('computer','windowInput',{type:'scroll',direction,pages},target),
      getAXState: (options = {}) => invoke('computer', 'windowAX', options, target),
      ...controls(target)
    });
    const app = ({target, windowSupport, controls: pinned}) => Object.freeze({
      ...(pinned ? controls(pinned.target) : queries(target, 'appQuery')),
      ...(windowSupport ? {
        getWindows: () => invoke('computer', 'getWindows', {}, target),
        getWindow: async id => windowHandle(await invoke('computer', 'getWindow', {id}, target))
      } : {}),
      getAXState: (options = {}) => invoke('computer', 'getAXState', options, target),
      getScreenshot: screenshot => invoke('computer', 'getScreenshot', {screenshot}, target),
      getAXStateAndScreenshot: (options = {}) => invoke('computer', 'getAXStateAndScreenshot', options, target),
      click: (ref, options = {}) => invoke('computer', 'click', {...options, ref}, target),
      clickAt: (x, y, options = {}) => invoke('computer', 'clickAt', {...options, x, y}, target),
      drag: (from, to) => invoke('computer', 'drag', {from, to}, target),
      typeText: text => invoke('computer', 'typeText', {text}, target),
      pressKey: key => invoke('computer', 'pressKey', {key}, target),
      setValue: (ref, value) => invoke('computer', 'setValue', {ref, value}, target),
      scroll: (direction, pages, ref) => invoke('computer', 'scroll', {direction, pages, ref}, target),
      performSecondaryAction: (ref, actionId) => invoke('computer', 'performSecondaryAction', {ref, actionId}, target)
    });
    globalThis.browser = Object.freeze({
      getTab: async (options = {}) => tab((await invoke('browser', 'getTab', {}, options.tabId)).tabId),
      listTabs: async () => (await invoke('browser', 'listTabs')).tabs,
      newTab: async url => tab((await invoke('browser', 'newTab', {url})).tabId),
      documentation: () => invoke('browser', 'documentation')
    });
    globalThis.computer = Object.freeze({
      getApp: async query => app(await invoke('computer', 'getApp', {query})),
      listApps: () => invoke('computer', 'listApps'),
      documentation: () => invoke('computer', 'documentation')
    });
    globalThis.console = Object.freeze({log: (...values) => print(values.map(v => typeof v === 'string' ? v : JSON.stringify(v)).join(' '))});
    return silent;
  })()`
}

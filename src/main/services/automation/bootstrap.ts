export function automationBootstrap(): string {
  return `(() => {
    const call = globalThis.__hostCall, print = globalThis.__print;
    delete globalThis.__hostCall; delete globalThis.__print;
    const silent = new WeakSet();
    const invoke = async (domain, name, args = {}, target) => {
      const response = JSON.parse(await call(domain, JSON.stringify({name, args, target})));
      if (!response.ok) throw Object.assign(new Error(response.error.message), response.error);
      if (domain === 'computer' && args.emit === false && response.value && typeof response.value === 'object') silent.add(response.value);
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
      handleDialog: options => invoke('browser', 'handleDialog', options, target)
    });
    const windowHandle = target => Object.freeze({
      pressKey: key => invoke('computer','windowInput',{type:'pressKey',key},target),
      typeText: text => invoke('computer','windowInput',{type:'typeText',text},target),
      scroll: (direction,pages) => invoke('computer','windowInput',{type:'scroll',direction,pages},target),
      getAXState: (options = {}) => invoke('computer', 'windowAX', options, target),
      query: (selector, options = {}) => invoke('computer', 'windowQuery', {...options, selector}, target),
      verify: conditions => invoke('computer', 'windowVerify', {conditions}, target),
      waitFor: (conditions, options = {}) => invoke('computer', 'windowWait', {...options, conditions}, target),
      locator: selector => Object.freeze({
        click: () => invoke('computer', 'locatorAct', {selector, type: 'click'}, target),
        setValue: value => invoke('computer', 'locatorAct', {selector, type: 'setValue', value}, target),
        selectText: (text, options = {}) => invoke('computer', 'locatorAct', {...options, selector, type: 'selectText', text}, target),
        performSecondaryAction: actionId => invoke('computer', 'locatorAct', {selector, type: 'performSecondaryAction', actionId}, target),
        verify: expect => invoke('computer', 'windowVerify', {conditions: [{selector, expect}]}, target),
        waitFor: (expect, options = {}) => invoke('computer', 'windowWait', {...options, conditions: [{selector, expect}]}, target)
      })
    });
    const app = ({target, windowSupport}) => Object.freeze({
      ...(windowSupport ? {
        getWindows: () => invoke('computer', 'getWindows', {}, target),
        getWindow: async id => windowHandle((await invoke('computer', 'getWindow', {id}, target)).target)
      } : {}),
      getAXState: (options = {}) => invoke('computer', 'getAXState', options, target),
      getScreenshot: () => invoke('computer', 'getScreenshot', {}, target),
      getAXStateAndScreenshot: (options = {}) => invoke('computer', 'getAXStateAndScreenshot', options, target),
      click: ref => invoke('computer', 'click', {ref}, target),
      clickAt: (x, y) => invoke('computer', 'clickAt', {x, y}, target),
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

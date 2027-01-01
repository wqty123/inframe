// Newtype Web MV3 adapter - classic content script loader (Refs #374).
// Chrome content_scripts are classic scripts; content.js is an ES module and
// must be listed in web_accessible_resources so this dynamic import works.
(() => {
  if (globalThis.__newtypeWebMv3LoaderStarted === true) return;
  globalThis.__newtypeWebMv3LoaderStarted = true;
  import(chrome.runtime.getURL('content.js'))
    .then((mod) => mod.bootWebMv3ContentScript())
    .catch((error) => {
      console.warn('[newtype-web-mv3] content module failed to load', error);
      globalThis.__newtypeWebMv3LoaderStarted = false;
    });
})();

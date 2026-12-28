// jsdom (the jest inside react-scripts 2.1.8) implements neither matchMedia
// nor scrollIntoView, and antd's responsive pieces call matchMedia at mount.
// The unit suite asserts pure logic and smoke-renders containers, so the
// mocks only need to exist and answer inertly.
window.matchMedia = window.matchMedia || (query => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
}));

window.HTMLElement.prototype.scrollIntoView = window.HTMLElement.prototype.scrollIntoView
  || (() => {});

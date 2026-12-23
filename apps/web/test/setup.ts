import "fake-indexeddb/auto";

// Chrome's scroll methods answer with a promise (jsdom has none of them). An effect that returns it as its cleanup
// stops the whole screen, so every test runs with that answer.
for (const m of ["scrollIntoView", "scrollTo", "scrollBy", "scroll"] as const) Object.defineProperty(Element.prototype, m, { configurable: true, writable: true, value: () => Promise.resolve() });

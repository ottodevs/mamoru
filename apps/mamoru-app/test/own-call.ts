/** A call of the code under test, whose paths are relative: the global `fetch` is one for all test files, and a timer that another one left running calls an absolute address. */
export const ownCall = (url: unknown): boolean => typeof url === 'string' && url.startsWith('/')

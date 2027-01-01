/** A call of the code under test, whose paths are relative (own-call.test.ts): the global `fetch` is one for all test files, and a timer that another one left running calls an absolute address. */
export const ownCall = (url: unknown): boolean => typeof url === 'string' && url.startsWith('/')

/** The answer to any other: nothing leaves a test. */
export const notOurs = (url: unknown): Promise<never> => Promise.reject(new Error(`not a call of this test: ${url instanceof Request ? url.url : String(url)}`))

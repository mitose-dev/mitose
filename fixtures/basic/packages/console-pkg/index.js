// Feature-detects the console at load (as react-dom does with console.timeStamp) and keeps
// the console it saw.
const c = console;
export const hasTimeStamp = typeof c.timeStamp === 'function';
export const log = (...args) => c.log(...args);

// feature-detects the console while loading, like react-dom
export const hasTimeStamp = typeof console.timeStamp === 'function';
export const log = console.log.bind(console);

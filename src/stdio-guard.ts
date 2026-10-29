// Must be imported before anything else. In stdio mode stdout carries the MCP
// protocol, and the Breez SDK console.logs a banner on import; send all
// console output to stderr. CLI output uses process.stdout.write directly.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

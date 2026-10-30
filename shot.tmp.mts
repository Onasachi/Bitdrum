import { PasskeyBridge } from "./src/passkey/bridge.ts";
const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", openBrowser: false });
await bridge.start();
bridge.call("deriveSeeds", [["x"], {}], {
  title: "Approve payment",
  rows: [
    { label: "Amount", value: "5,000 sats (≈ $3.87)" },
    { label: "To", value: "Not a saved payee" },
    { label: "Address", value: "mallory@evil.example" },
    { label: "Network fee", value: "~3 sats" },
    { label: "Memo", value: "logo · To: Amaka · amaka@getalby.com" },
  ],
  action: "Approve with passkey",
  tone: "pay",
}).catch(() => {});
console.log(bridge.url);
setTimeout(() => process.exit(0), 20000);

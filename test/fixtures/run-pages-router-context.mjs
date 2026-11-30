import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import { loadNativeBundle } from './native-request-owner.mjs';

// Next expects the runtime to install this before any App Router storage module
// is evaluated, including cache-handler dependencies loaded by a Pages bundle.
globalThis.AsyncLocalStorage = AsyncLocalStorage;

const { default: dispatch } = await loadNativeBundle(pathToFileURL(process.argv[2]));
let body = "";
await dispatch(
  "/",
  { headers: { host: "localhost" }, __brrrd_request_meta: {} },
  {
    end(chunk = "") {
      body += String(chunk);
    },
    writeHead() {},
  },
);
process.stdout.write(body);

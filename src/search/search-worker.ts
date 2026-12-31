/**
 * Worker-thread entry that runs lcm_grep / recall searches on its own
 * read-only SQLite connection, so slow scans never block the Gateway's main
 * event loop. Bundled separately as dist/search-worker.js.
 */
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { ConversationStore } from "../store/conversation-store.js";
import { SummaryStore } from "../store/summary-store.js";
import type {
  SearchWorkerData,
  SearchWorkerRequest,
  SearchWorkerResponse,
} from "./search-worker-protocol.js";

const SEARCH_WORKER_BUSY_TIMEOUT_MS = 30_000;

const port = parentPort;
if (!port) {
  throw new Error("search-worker must run as a worker thread");
}

const data = workerData as SearchWorkerData;
const db = new DatabaseSync(data.databasePath, { readOnly: true });
db.exec(`PRAGMA busy_timeout = ${SEARCH_WORKER_BUSY_TIMEOUT_MS}`);
const storeOptions = {
  fts5Available: data.fts5Available,
  searchScanLimits: data.searchScanLimits,
};
const conversationStore = new ConversationStore(db, storeOptions);
const summaryStore = new SummaryStore(db, storeOptions);

async function runSearch(request: SearchWorkerRequest) {
  switch (request.kind) {
    case "messages":
      return conversationStore.searchMessagesInProcess(request.input);
    case "summaries":
      return summaryStore.searchSummariesInProcess(request.input);
    case "files":
      return {
        results: await summaryStore.searchLargeFilesInProcess(request.input),
        scanLimited: false,
      };
  }
}

port.on("message", async (request: SearchWorkerRequest) => {
  let response: SearchWorkerResponse;
  try {
    response = { id: request.id, ok: true, outcome: await runSearch(request) };
  } catch (error) {
    response = {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  port.postMessage(response);
});

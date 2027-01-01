/**
 * Worker-thread entry for read-only FTS checks and /lossless doctor clean.
 * Separate connections keep backup, batched deletes and quick_check off
 * the Gateway main thread. Bundled separately as dist/doctor-cleaner-worker.js.
 */
import { checkFtsIntegrity } from "../db/sqlite-info.js";
import { parentPort, workerData } from "node:worker_threads";
import { closeLcmConnection, createLcmDatabaseConnection } from "../db/connection.js";
import {
  runDoctorCleanerTaskInProcess,
  type DoctorCleanerTask,
  type DoctorCleanerWorkerResponse,
} from "./lcm-doctor-cleaner-task.js";

const port = parentPort;
if (!port) {
  throw new Error("doctor-cleaner-worker must run as a worker thread");
}

const task = workerData as DoctorCleanerTask;
let response: DoctorCleanerWorkerResponse;
try {
  if (task.kind === "integrity") {
    response = { ok: true, result: { kind: "integrity", checks: checkFtsIntegrity(task.databasePath) } };
  } else {
    const db = createLcmDatabaseConnection(task.databasePath);
    try {
      response = { ok: true, result: runDoctorCleanerTaskInProcess(db, task) };
    } finally {
      closeLcmConnection(db);
    }
  }
} catch (error) {
  response = { ok: false, error: error instanceof Error ? error.message : String(error) };
}
port.postMessage(response);

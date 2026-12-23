// demoPlays (recorder.mjs) off the relay's thread: a long match's takes half a second, which
// the live streams can't wait for. workerData: { file (a .sdm), seconds, scores }; it posts
// { highlights, rating }.
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { demoPlays } from './recorder.mjs';

parentPort.postMessage(demoPlays(fs.readFileSync(workerData.file), workerData.seconds, workerData.scores));

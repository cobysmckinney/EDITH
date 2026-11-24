import { parentPort, workerData } from 'node:worker_threads';
if (workerData.mode === 'stall') while (true) {} // deterministic noncooperative decode simulation
if (workerData.mode === 'heap') { const arrays = []; while (true) arrays.push(Array(1_000_000).fill(arrays.length)); }
if (workerData.mode === 'oversize') parentPort.postMessage({ items: [{ page: 1, text: 'PRIVATE'.repeat(200_000) }], warnings: [], complete: true });
if (workerData.mode === 'late') setTimeout(() => parentPort.postMessage({ items: [{ page: 1, text: 'PRIVATE' }], warnings: [], complete: true }), 60);

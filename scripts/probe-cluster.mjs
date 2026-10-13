// 逐个探针：Windows 上让 cluster 真正把请求分给不同 worker 的可行组合。
//   policy=rr|none  ×  mode=plain|exclusive
// 结论用于决定 src/index.ts 的端口共享策略。
import cluster from 'node:cluster';
import http from 'node:http';

const MODE = process.env.PROBE_MODE || 'plain';
const POLICY = process.env.PROBE_POLICY || 'rr';
const PORT = 23333;
const N = Number(process.env.PROBE_N || 4);

if (POLICY === 'rr') cluster.schedulingPolicy = cluster.SCHED_RR;

if (cluster.isPrimary) {
  for (let i = 0; i < N; i++) {
    cluster.fork({ PROBE_MODE: MODE, PROBE_POLICY: POLICY, PROBE_N: String(N) });
  }
  const failed = [];
  cluster.on('exit', (w) => failed.push(w.process.pid));

  setTimeout(async () => {
    const seen = [];
    for (let i = 0; i < 12; i++) {
      try {
        seen.push(
          await new Promise((res, rej) => {
            const req = http.get({ host: '127.0.0.1', port: PORT, path: '/' }, (r) => {
              let b = '';
              r.on('data', (d) => (b += d));
              r.on('end', () => res(b.trim()));
            });
            req.on('error', rej);
            req.setTimeout(1500, () => req.destroy(new Error('timeout')));
          })
        );
      } catch (e) {
        seen.push('ERR:' + e.message);
      }
    }
    console.log(
      JSON.stringify(
        { policy: POLICY, mode: MODE, distinct: [...new Set(seen)].length, responses: seen, exited: failed },
        null,
        2
      )
    );
    for (const id in cluster.workers) cluster.workers[id].kill();
    process.exit(0);
  }, 2000);
} else {
  const opts = { port: PORT, host: '127.0.0.1' };
  if (MODE === 'exclusive') opts.exclusive = false;
  const srv = http.createServer((_req, res) => res.end(String(process.pid)));
  srv.on('error', (e) => {
    console.error(`WORKER ${process.pid} listen error ${e.code}`);
    process.exit(7);
  });
  srv.listen(opts);
}

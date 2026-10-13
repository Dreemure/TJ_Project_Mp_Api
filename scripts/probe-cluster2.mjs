// 诊断：确认 cluster.schedulingPolicy 是否真的生效，以及 RR 模式下请求是否分发。
import cluster from 'node:cluster';
import http from 'node:http';

const PORT = 23444;
const N = 4;

if (cluster.isPrimary) {
  console.log(
    JSON.stringify({
      phase: 'primary',
      schedulingPolicy: cluster.schedulingPolicy,
      SCHED_RR: cluster.SCHED_RR,
      SCHED_NONE: cluster.SCHED_NONE,
      env: process.env.NODE_CLUSTER_SCHED_POLICY ?? null,
      pid: process.pid,
    })
  );
  const kids = [];
  for (let i = 0; i < N; i++) kids.push(cluster.fork());
  cluster.on('message', (_w, m) => console.log('MSG', JSON.stringify(m)));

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
    console.log('RESULT ' + JSON.stringify({ distinct: [...new Set(seen)].length, seen }));
    for (const id in cluster.workers) cluster.workers[id].kill();
    process.exit(0);
  }, 2000);
} else {
  const srv = http.createServer((_req, res) => res.end(String(process.pid)));
  srv.on('error', (e) => {
    process.send?.({ pid: process.pid, err: e.code });
  });
  srv.listen({ port: PORT, host: '127.0.0.1' }, () => {
    process.send?.({ pid: process.pid, listening: true });
  });
}

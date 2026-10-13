/**
 * 一次性探针：搞清 @elysia/node 的 listen 回调到底给了什么，
 * 以及"真实监听端口"什么时候才能取到。
 *
 * 背景：适配器在 `callback(serverInfo)` 里是**同步**调用的（构造完 srvx server 就回调），
 * 此时 socket 还没绑定，`address()` 返回 null。所以不能用回调时机当作"已监听"。
 */
import { Elysia } from 'elysia';
import { node } from '@elysia/node';

const app = new Elysia({ adapter: node(), precompile: false }).get('/', () => 'ok');

app.listen({ port: 0, hostname: '127.0.0.1' }, (info) => {
  const raw = info?.raw;
  const nodeServer = raw?.node?.server;
  console.log(
    JSON.stringify(
      {
        phase: 'callback',
        infoPort: info?.port ?? null,
        hasRaw: Boolean(raw),
        rawKeys: raw ? Object.keys(raw).slice(0, 20) : null,
        hasNodeServer: Boolean(nodeServer),
        nodeServerType: nodeServer ? typeof nodeServer : null,
        addressAtCallback: typeof nodeServer?.address === 'function' ? nodeServer.address() : 'no address()',
      },
      null,
      2
    )
  );

  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    const addr = nodeServer?.address?.();
    if (addr && typeof addr === 'object' && addr.port) {
      console.log(JSON.stringify({ phase: 'listening', tries, ms: tries * 10, address: addr }, null, 2));
      clearInterval(timer);
      // 真的能服务吗？
      fetch(`http://127.0.0.1:${addr.port}/`)
        .then((r) => r.text())
        .then((t) => {
          console.log(`HTTP 探测: ${t}`);
          process.exit(0);
        })
        .catch((e) => {
          console.log(`HTTP 探测失败: ${e.message}`);
          process.exit(1);
        });
      return;
    }
    if (tries > 300) {
      console.log(JSON.stringify({ phase: 'timeout', tries, lastAddress: addr ?? null }));
      clearInterval(timer);
      process.exit(2);
    }
  }, 10);
});

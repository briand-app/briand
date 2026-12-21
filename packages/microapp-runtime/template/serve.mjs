import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
const root = resolve('dist');
const headers = await readFile(resolve(root, '_headers'), 'utf8');
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = resolve(root, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!path.startsWith(root + sep)) {
      response.writeHead(404);
      response.end();
      return;
    }
    for (const line of headers.split('\n').slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) response.setHeader(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    response.setHeader(
      'Content-Type',
      path.endsWith('.js')
        ? 'application/javascript'
        : path.endsWith('.css')
          ? 'text/css'
          : path.endsWith('.json')
            ? 'application/json'
            : path.endsWith('.svg')
              ? 'image/svg+xml'
              : path.endsWith('.png')
                ? 'image/png'
                : 'text/html',
    );
    response.end(await readFile(path));
  } catch {
    response.writeHead(404);
    response.end();
  }
});
server.listen(4173, '127.0.0.1', () => process.stdout.write('Local preview: http://127.0.0.1:4173/?demo=1\n'));

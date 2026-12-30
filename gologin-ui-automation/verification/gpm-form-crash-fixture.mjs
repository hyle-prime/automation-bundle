import http from 'node:http';

// Local, synthetic controls only; no verification requests or real personal data.
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(request.url === '/frame'
    ? '<!doctype html><title>GPM form diagnostic</title><label>Test field <input id="fixture-input" autocomplete="off"></label><button type="button">Test action</button>'
    : '<!doctype html><title>GPM form diagnostic</title><style>iframe{width:360px;height:400px;margin:20px}</style><iframe src="http://localhost:18764/frame"></iframe>');
});
server.listen(18764, '0.0.0.0', () => console.log('Synthetic fixture ready on port 18764'));

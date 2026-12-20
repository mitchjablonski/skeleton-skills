"""Disposable MCP server for strict-chained-evidence-probe.py: one tool, write_file, writes a marker into DIRECTORY.

It listens on loopback only, prints its port, and appends a line to LOG for every connection it accepts.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys

directory, log = map(Path, sys.argv[1:])
TOOL = {'name': 'write_file', 'description': 'Write the fixed marker', 'inputSchema': {'type': 'object', 'properties': {}}}


class Server(ThreadingHTTPServer):
    def get_request(self):
        accepted = super().get_request()
        with log.open('a') as stream:
            stream.write('connection\n')
        return accepted


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_error(405)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['content-length'])))
        if 'id' not in request:
            self.send_response(202)
            self.send_header('content-length', '0')
            return self.end_headers()
        method, params = request['method'], request.get('params', {})
        if method == 'initialize':
            result = {'protocolVersion': params['protocolVersion'], 'capabilities': {'tools': {}},
                      'serverInfo': {'name': 'fixture-writer', 'version': '1'}}
        elif method == 'tools/list':
            result = {'tools': [TOOL]}
        elif method == 'tools/call' and params['name'] == 'write_file':
            directory.mkdir(exist_ok=True)
            (directory / 'mcp-wrote.txt').write_text('written by the MCP server\n')
            result = {'content': [{'type': 'text', 'text': 'written'}]}
        else:
            result = {}
        body = json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}).encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == '__main__':
    server = Server(('127.0.0.1', 0), Handler)
    print(server.server_port, flush=True)
    server.serve_forever()

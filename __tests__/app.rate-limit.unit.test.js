jest.mock('../config', () => ({}));
jest.mock('deribit-v2-ws-gitchrisqueen');
jest.mock('morgan', () => () => (req, res, next) => next());

const express = require('express');
const fs = require('fs');
const http = require('http');

let server;

beforeAll(async () => {
    const listen = jest.spyOn(express.application, 'listen').mockImplementation(() => {});
    const argv = jest.replaceProperty(process, 'argv', [...process.argv.slice(0, 2), 'none']);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
        require('../src/app');
        server = http.createServer(listen.mock.contexts[0]);
    } finally {
        log.mockRestore();
        argv.restore();
        listen.mockRestore();
    }
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
});

function request(path, method = 'GET') {
    return new Promise((resolve, reject) => {
        http.request({host: '127.0.0.1', port: server.address().port, path, method}, res => {
            res.resume();
            res.on('end', () => resolve(res));
            res.on('error', reject);
        }).on('error', reject).end();
    });
}

test('rejects excess root requests before disk access and leaves the static quota available', async () => {
    const readFile = jest.spyOn(fs, 'readFile');
    try {
        for (let i = 0; i < 120; i++) {
            expect((await request('/')).statusCode).toBe(200);
        }

        const blocked = await request('/', 'POST');
        expect(blocked.statusCode).toBe(429);
        expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
        expect(readFile).toHaveBeenCalledTimes(120);
        expect((await request('/src/app.js')).statusCode).toBe(200);
    } finally {
        readFile.mockRestore();
    }
});

var fs = require('fs');
var path = require('path');

var wwwDir = path.join(__dirname, 'www');
var mimeTypes = {
    '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon', '.gif': 'image/gif', '.webp': 'image/webp',
    '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.json': 'application/json',
    '.map': 'application/json', '.txt': 'text/plain', '.mp3': 'audio/mpeg'
};

function responseGone(res) {
    return !!(res.destroyed || (res.socket && res.socket.destroyed));
}

function serveStatic(urlPath, res, next) {
    var decoded;
    try { decoded = decodeURIComponent(urlPath.split('?')[0]); } catch (_) { return next(); }
    if (decoded.indexOf('\0') !== -1) return next();
    var relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    var stream = null;
    res.on('close', function() { if (stream) stream.destroy(); });
    res.on('error', function() { if (stream) stream.destroy(); });
    fs.realpath(wwwDir, function(rootErr, wwwReal) {
        if (rootErr) return next();
        var filePath = path.resolve(wwwReal, relative);
        var prefix = wwwReal + path.sep;
        if (filePath !== wwwReal && filePath.indexOf(prefix) !== 0) return next();
        fs.realpath(filePath, function(fileErr, fileReal) {
            if (fileErr || fileReal.indexOf(prefix) !== 0) return next();
            fs.stat(fileReal, function(err, stat) {
                if (err || !stat.isFile()) return next();
                if (responseGone(res)) return;
                if (res.headersSent) {
                    if (!res.writableEnded && !res.finished) res.end();
                    return;
                }
                var ext = path.extname(fileReal).toLowerCase();
                res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
                stream = fs.createReadStream(fileReal);
                stream.on('error', function() { res.destroy(); });
                stream.pipe(res);
            });
        });
    });
}

module.exports = { serveStatic: serveStatic, wwwDir: wwwDir };

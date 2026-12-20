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

function serveStatic(urlPath, res, next) {
    var decoded;
    try { decoded = decodeURIComponent(urlPath.split('?')[0]); } catch (_) { return next(); }
    if (decoded.indexOf('\0') !== -1) return next();
    var relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    var wwwResolved = path.resolve(wwwDir);
    var filePath = path.resolve(wwwResolved, relative);
    var prefix = wwwResolved + path.sep;
    if (filePath !== wwwResolved && filePath.indexOf(prefix) !== 0) return next();

    fs.stat(filePath, function(err, stat) {
        if (err || !stat.isFile()) return next();
        var ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
        var stream = fs.createReadStream(filePath);
        stream.on('error', function() { try { res.end(); } catch (_) {} });
        stream.pipe(res);
    });
}

module.exports = { serveStatic: serveStatic, wwwDir: wwwDir };
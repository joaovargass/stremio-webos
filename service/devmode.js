var dns = require('dns');
var https = require('https');
var url = require('url');
var fs = require('fs');
var state = require('./state');
var util = require('./launch-util');

function settingsProblem(settings) {
    // The timings come from tweaks.json. A missing one is reported, never replaced by a value written here: an undefined connect timer fires at once and fails every renewal
    var missing = ['connectTimeoutMs', 'answerTimeoutMs', 'retryMs'].filter(function(key) { return !(Number(settings[key]) > 0); });
    return missing.length ? missing.map(function(key) { return 'devMode.' + key; }).join(', ') + ' missing or not a positive number in tweaks.json' : null;
}

function resetTarget(settings, token) {
    // Only an https address is used: https.get throws on any other protocol inside the DNS callback
    var target = url.parse(settings.resetUrl + '?sessionToken=' + encodeURIComponent(token));
    return target.protocol === 'https:' && target.hostname ? target : null;
}

function renewDevMode(attempt) {
    var settings = state.tweaks.devMode || {};
    if (settings.keepAlive === false) return;
    var problem = settingsProblem(settings);
    if (problem) return console.warn('[devmode] Cannot renew the Developer Mode session: ' + problem);
    var token = '';
    try { token = fs.readFileSync(settings.tokenPath, 'utf8').trim(); } catch (err) { return console.warn('[devmode] Cannot renew the Developer Mode session: its token is not readable (' + err.code + ')'); }
    if (!/^[0-9A-Za-z]+$/.test(token)) return console.warn('[devmode] Cannot renew the Developer Mode session: its token has an unexpected format');
    attempt = attempt || 1;
    var retry = util.once(function(reason) {
        var again = attempt < (settings.retries || 0);
        console.warn('[devmode] Developer Mode renewal attempt ' + attempt + ' failed (' + reason + '), ' + (again ? 'trying again in ' + Math.round(settings.retryMs / 1000) + ' s' : 'next try at the next scheduled renewal'));
        if (again) setTimeout(function() { renewDevMode(attempt + 1); }, settings.retryMs);
    });
    var target = resetTarget(settings, token);
    if (!target) return console.warn('[devmode] Cannot renew the Developer Mode session: devMode.resetUrl is not an https address');
    dns.lookup(target.hostname, { all: true }, function(err, addresses) {
        if (err) return retry(err.code || err.message);
        renewThrough(target, addresses, settings, attempt, retry);
    });
}

function renewThrough(target, addresses, settings, attempt, retry) {
    if (!addresses.length) return retry('no address of ' + target.hostname + ' answered');
    var address = addresses[0];
    var moveOn = util.once(function(reason) {
        console.warn('[devmode] The renewal service at ' + address.address + ' did not answer (' + reason + '), trying its next address');
        renewThrough(target, addresses.slice(1), settings, attempt, retry);
    });
    var lookup = function(host, opts, callback) {
        if (opts && opts.all) return callback(null, [address]);
        callback(null, address.address, address.family);
    };
    var options = Object.assign({}, target, { timeout: settings.answerTimeoutMs, lookup: lookup });
    var bodyCap = settings.answerMaxBytes || 65536;
    var req = https.get(options, function(res) {
        var body = '';
        var size = 0;
        res.setEncoding('utf8');
        res.on('data', function(part) {
            size += part.length;
            if (size <= bodyCap) body += part;
        });
        res.on('end', function() {
            if (size > bodyCap) return retry('answer too large');
            if (res.statusCode === 200 && /"result"\s*:\s*"success"/.test(body)) return console.log('[devmode] Developer Mode session renewed through ' + address.address + (attempt > 1 ? ' on attempt ' + attempt : ''));
            retry('HTTP ' + res.statusCode);
        });
        res.on('error', function(err) { retry(err.code || err.message); });
    });
    req.on('socket', function(socket) {
        var connectTimer = setTimeout(function() { req.destroy(new Error('no connection in ' + Math.round(settings.connectTimeoutMs / 1000) + ' s')); }, settings.connectTimeoutMs);
        socket.once('connect', function() { clearTimeout(connectTimer); });
        socket.once('close', function() { clearTimeout(connectTimer); });
    });
    req.on('timeout', function() { req.destroy(new Error('no answer in ' + Math.round(settings.answerTimeoutMs / 1000) + ' s')); });
    req.on('error', function(err) { moveOn(err.code || err.message); });
}

module.exports = { renewDevMode: renewDevMode };
// Ranking text helpers for webos-enhance.js: compile the ranking regexes and
// parse addon stream labels (seeds, runtime, size, notice rows).
(function () {
    var NOTICE = /reinstall|re-install|configure (this|the) addon|install the addon|not configured|expired|invalid (api )?key|update (this|the) addon/i;

    function compileRules(rank) {
        // Build every ranking regex once so scoring stays cheap on the TV CPU
        if (!rank) return null;
        var penalties = [
            ['enhance.warn.unsupportedAudio', rank.unsupportedAudio],
            ['enhance.warn.remux', rank.remux],
            ['enhance.warn.threeD', rank.threeD],
            ['enhance.warn.cinemaCopy', rank.cinemaCopy],
            ['enhance.warn.audioDescription', rank.audioDescription]
        ].map(function (entry) {
            return { regex: new RegExp(entry[1].pattern), penalty: entry[1].penalty, labelKey: entry[0] };
        });
        return {
            goodAudio: new RegExp(rank.goodAudio.pattern),
            surround: new RegExp(rank.surround.pattern),
            penalties: penalties,
            dolbyVision: new RegExp(rank.dolbyVisionOnly.pattern),
            hdr: new RegExp(rank.dolbyVisionOnly.hdrPattern)
        };
    }

    function streamText(stream) {
        // Concatenate every human readable field the addon provides
        var hints = stream.behaviorHints || {};
        return [stream.name, stream.title, stream.description, hints.filename].filter(Boolean).join(' ').toLowerCase();
    }

    function parseSeeds(text) {
        // Torrentio and similar addons report seeders as "👤 N"
        var match = /👤\s*(\d+)/.exec(text);
        return match ? parseInt(match[1], 10) : null;
    }

    function runtimeSeconds(runtime) {
        // Parse "68 min", "1h 30min" or "2h" into seconds
        var text = String(runtime || '');
        var h = /(\d+)\s*h/i.exec(text);
        var m = /(\d+)\s*m/i.exec(text);
        var total = (h ? parseInt(h[1], 10) * 3600 : 0) + (m ? parseInt(m[1], 10) * 60 : 0);
        return total || null;
    }

    function sizeBytes(text) {
        // Torrentio-like descriptions carry the file size as "💾 4.01 GB"
        var match = /💾\s*([\d.]+)\s*(tb|gb|mb)/i.exec(text);
        if (!match) return null;
        var unit = { tb: 1e12, gb: 1e9, mb: 1e6 }[match[2].toLowerCase()];
        return parseFloat(match[1]) * unit;
    }

    function isNotice(stream) {
        // Addons publish messages as fake streams (reinstall, configure, expired key); a real direct link points at a file, not at a home page
        if (stream.infoHash) return false;
        var text = String(stream.name || '') + ' ' + String(stream.title || '') + ' ' + String(stream.description || '');
        var url = typeof stream.url === 'string' ? stream.url : '';
        return !/^https?:\/\/[^/]+\/[^?#]/.test(url) || NOTICE.test(text);
    }

    window.__stremioTweaksRank = {
        compileRules: compileRules,
        streamText: streamText,
        parseSeeds: parseSeeds,
        runtimeSeconds: runtimeSeconds,
        sizeBytes: sizeBytes,
        isNotice: isNotice
    };
})();

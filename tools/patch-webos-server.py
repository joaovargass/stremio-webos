"""Adapt the webOS streaming server build to the TV app.

The webOS build sets HLS_V2_DISABLED at start, so its /hlsv2 router is never mounted and
/hlsv2 requests fall into older routes ("Cannot parse path", 415). The TV app ships its own
small ffmpeg and needs that converter for DTS/TrueHD audio and pictures the TV cannot decode.
The mp4 track reader also prints every box it parses, Buffers included, on each track listing,
which costs TV CPU and buries the service log. Every new torrent starts a cache cleanup; when
several start together, two cleanups delete the same leftover file and the second one logged
the missing file as an error, although the file being gone is the goal. The player timeline
needs to show which parts of a file are downloaded and well seeded, which only the engine knows,
so a /<infohash>/<file>/pieces.json route returns that map, and the playback doctor reads from the same route how
much data follows the playhead without a gap.

Usage: python3 tools/patch-webos-server.py path/to/server.js
"""

import os
import sys
import tempfile

# Per-file piece map for the player timeline: for each of N equal parts of the file, the share of pieces already
# downloaded, how many connected peers hold them on average (a wire keeps its peer's pieces as a plain array of
# booleans), and the ranges the engine is fetching first; with a byte position, also the downloaded bytes that
# follow it without a gap (buckets=0 skips the parts, for a cheap check of the data ahead of the playhead)
PIECE_MAP = (
    "function getPieceMap(e,idx,n,at){"
    "if(!e||!e.torrent||!e.bitfield||!e.torrent.files[idx])return null;"
    "if(!e.swarm||!e.selection||!Array.isArray(e.selection))return null;"
    "var file=e.torrent.files[idx],size=e.torrent.pieceLength,"
    "start=file.offset/size|0,end=(file.offset+file.length-1)/size|0,total=end-start+1,"
    'count="0"===n?0:Math.max(1,Math.min(400,parseInt(n,10)||100,total)),wires=e.swarm.wires||[],parts=[],ahead=null;'
    'if(null!=at&&""!==at){var pos=file.offset+Math.max(0,Math.min(file.length-1,parseInt(at,10)||0)),p=pos/size|0;'
    "for(;p<=end&&e.bitfield.get(p);)p++;ahead=Math.max(0,Math.min(file.offset+file.length,p*size)-pos)}"
    "for(var b=0;b<count;b++){"
    "var from=start+Math.floor(b*total/count),to=start+Math.floor((b+1)*total/count)-1,have=0,held=0;"
    "for(var i=from;i<=to;i++){e.bitfield.get(i)&&have++;"
    "for(var w=0;w<wires.length;w++)wires[w].peerPieces[i]&&held++}"
    "var len=to-from+1;parts.push([Math.round(have/len*100)/100,Math.round(held/len*10)/10])}"
    "return{pieceLength:size,pieces:total,peers:wires.length,downloadSpeed:e.swarm.downloadSpeed(),ahead:ahead,"
    "parts:parts,selections:e.selection.reduce((function(a,s){if(s.to<start)return a;"
    "var f=Math.max(0,(s.from-start)|0),t=Math.min(total-1,(s.to-start)|0);"
    "return t<f?a:(a.push([f,t,s.priority]),a)}),[])}}"
)

PATCHES = [
    (
        "process.env.NO_CORS=1,process.env.HLS_V2_DISABLED=1,process.env.UNITY_ENV&&",
        "process.env.NO_CORS=1,process.env.UNITY_ENV&&",
    ),
    (
        "return console.log(a),!u&&i?",
        "return!u&&i?",
    ),
    (
        "deleted++,fs.unlink(f.path,(function(e){e&&console.error(e)}))",
        'deleted++,fs.unlink(f.path,(function(e){e&&"ENOENT"!==e.code&&console.error(e)}))',
    ),
    (
        "function getStatistics(e,idx){",
        PIECE_MAP + "function getStatistics(e,idx){",
    ),
    (
        (
            'router.get("/:infoHash/:idx/stats.json",(function(req,res){res.writeHead(200,jsonHead),'
            "res.end(JSON.stringify(getStatistics(engines[req.params.infoHash],req.params.idx)))})),"
        ),
        (
            'router.get("/:infoHash/:idx/stats.json",(function(req,res){res.writeHead(200,jsonHead),'
            "res.end(JSON.stringify(getStatistics(engines[req.params.infoHash],req.params.idx)))})),"
            'router.get("/:infoHash/:idx/pieces.json",(function(req,res){try{var q=url.parse(req.url,!0).query,'
            "body=JSON.stringify(getPieceMap(engines[req.params.infoHash],req.params.idx,q.buckets,q.at));"
            'res.writeHead(200,jsonHead),res.end(body)}catch(err){if(!res.headersSent)res.writeHead(500,jsonHead);'
            'res.end(JSON.stringify({error:String(err&&err.message||err)}))}})),'
        ),
    ),
]


def _already_applied(old: str, new: str, old_count: int, new_count: int) -> bool:
    """Return True when this patch is present and no unpatched copy remains."""
    # New text that contains the old needle is a wrap, not a second independent site
    if old_count == 0 and new_count >= 1:
        return True
    return old_count >= 1 and new_count == 1 and old in new


def patch(path: str) -> None:
    """Apply every patch exactly once, skipping applied ones and failing loudly on layout changes."""
    # Read as surrogate-escaped text so the minified bundle round-trips unchanged
    with open(path, encoding="utf-8", errors="surrogateescape") as handle:
        source = handle.read()
    applied = 0
    for old, new in PATCHES:
        old_count = source.count(old)
        new_count = source.count(new)
        if old_count == 1 and new_count == 0:
            source = source.replace(old, new, 1)
            applied += 1
            continue
        if _already_applied(old, new, old_count, new_count):
            continue
        if old_count == 0 and new_count > 1:
            sys.exit(f"ERROR: ambiguous already-applied patch near {old[:50]!r}")
        sys.exit(
            f"ERROR: expected 1 occurrence of {old[:50]!r}, found {old_count} (new count {new_count})"
        )
    directory = os.path.dirname(os.path.abspath(path)) or "."
    handle = None
    tmp_path = None
    try:
        handle, tmp_path = tempfile.mkstemp(
            prefix=f".{os.path.basename(path)}.", suffix=".tmp", dir=directory
        )
        with os.fdopen(handle, "w", encoding="utf-8", errors="surrogateescape") as out:
            handle = None
            out.write(source)
        # mkstemp is 0600; the packaged service must be world-readable on the TV
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if handle is not None:
            os.close(handle)
        if tmp_path is not None:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    print(f"server.js patched: {applied} of {len(PATCHES)} changes applied now")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: python3 tools/patch-webos-server.py path/to/server.js", file=sys.stderr)
        sys.exit(2)
    patch(sys.argv[1])

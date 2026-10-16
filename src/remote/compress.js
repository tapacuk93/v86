/* global CompressionStream, DecompressionStream */
// deflate-raw in both directions. Node's zlib runs on its thread pool and
// takes a level, so level 1 keeps the emulator thread free and the
// latency low; elsewhere the platform's CompressionStream is used.

let zlib = null;
if(typeof process !== "undefined" && process.versions && process.versions.node)
{
    try
    {
        zlib = await import("node:zlib");
    }
    catch(e)
    {
        zlib = null;
    }
}

async function through_stream(bytes, stream)
{
    const response = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await response.arrayBuffer());
}

/**
 * @param {Uint8Array} bytes
 * @return {Promise<Uint8Array>}
 */
export function compress(bytes)
{
    if(zlib)
    {
        return new Promise((resolve, reject) =>
        {
            zlib.deflateRaw(bytes, { level: 1, memLevel: 9 }, (err, out) =>
            {
                err ? reject(err) : resolve(new Uint8Array(out.buffer, out.byteOffset, out.length));
            });
        });
    }
    return through_stream(bytes, new CompressionStream("deflate-raw"));
}

/**
 * @param {Uint8Array} bytes
 * @return {Promise<Uint8Array>}
 */
export function decompress(bytes)
{
    if(zlib)
    {
        return new Promise((resolve, reject) =>
        {
            zlib.inflateRaw(bytes, (err, out) =>
            {
                err ? reject(err) : resolve(new Uint8Array(out.buffer, out.byteOffset, out.length));
            });
        });
    }
    return through_stream(bytes, new DecompressionStream("deflate-raw"));
}

// S3MissionFiles: serve mission files that are not on disk from an S3 prefix.
//
// MMGIS mounts its own /Missions file route before any backend plugin's onceInit, and that
// route falls through when a file is not on disk. This plugin mounts on /Missions behind it,
// so it sees only requests that already passed the site login and the mission-viewing check
// and found no local file. It applies the same mission check itself as well, so it stays safe
// if a later MMGIS mounts plugins earlier.
//
//   /Missions/<mission>/<path>   ->   <MISSIONS_S3_URI><mission>/<path>
//
// Read-only and stateless: each response is streamed from S3 and nothing is kept on the
// server. The browser caches (Cache-Control: private, so no shared cache holds a file a
// mission restricts); ETag and Last-Modified come from S3, so a revalidation is a 304.

const path = require("path");
// plugins/<container>/backend/S3MissionFiles -> the MMGIS root is four levels up
const logger = require(path.resolve(__dirname, "../../../../API/logger"));

const NAME = "S3MissionFiles";
const log = (level, msg, err) => logger(level, msg, NAME, null, err);

// "s3://bucket/some/prefix" -> { bucket, prefix: "some/prefix/" }
function parseUri(uri) {
  const found = /^s3:\/\/([^/]+)\/?(.*)$/.exec(String(uri || "").trim());
  if (!found) return null;
  const prefix = found[2] && !found[2].endsWith("/") ? found[2] + "/" : found[2];
  return { bucket: found[1], prefix };
}

// The object key for a request path relative to /Missions, or null if it is not a plain file
// path: no "..", no empty segment, no trailing slash, nothing outside a mission folder.
function keyFor(prefix, reqPath) {
  let rel;
  try {
    rel = decodeURIComponent(reqPath.split("?")[0]).replace(/\\/g, "/");
  } catch (err) {
    return null;
  }
  const parts = rel.split("/").slice(1);
  if (parts.length < 2) return null;
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("\0"))) return null;
  return prefix + parts.join("/");
}

function handler(client, bucket, prefix, maxAge) {
  const { GetObjectCommand, HeadObjectCommand } = require("@aws-sdk/client-s3");
  return async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const key = keyFor(prefix, req.path);
    if (key == null) return next();

    const input = { Bucket: bucket, Key: key };
    if (req.headers["if-none-match"]) input.IfNoneMatch = req.headers["if-none-match"];
    if (req.headers["if-modified-since"]) {
      const since = new Date(req.headers["if-modified-since"]);
      if (!isNaN(since)) input.IfModifiedSince = since;
    }
    if (req.method === "GET" && req.headers.range) input.Range = req.headers.range;

    let out;
    try {
      out = await client.send(
        req.method === "HEAD" ? new HeadObjectCommand(input) : new GetObjectCommand(input)
      );
    } catch (err) {
      const status = (err.$metadata && err.$metadata.httpStatusCode) || 0;
      if (status === 304) {
        res.set("Cache-Control", `private, max-age=${maxAge}`);
        return res.status(304).end();
      }
      if (status === 412) return res.status(412).end();
      if (status === 416) return res.status(416).end();
      // Missing (404), or not readable by our role (403): MMGIS's own 404 answers either.
      if (status === 404 || status === 403 || err.name === "NoSuchKey" || err.name === "NotFound")
        return next();
      log("error", `Reading s3://${bucket}/${key} failed: ${err.name || "error"}`, err);
      return res.sendStatus(502);
    }

    res.status(out.ContentRange ? 206 : 200);
    res.set({
      "Content-Type": out.ContentType || "application/octet-stream",
      "Cache-Control": `private, max-age=${maxAge}`,
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
    });
    if (out.ContentLength != null) res.set("Content-Length", String(out.ContentLength));
    if (out.ContentRange) res.set("Content-Range", out.ContentRange);
    if (out.ETag) res.set("ETag", out.ETag);
    if (out.LastModified) res.set("Last-Modified", out.LastModified.toUTCString());
    if (req.method === "HEAD" || !out.Body) return res.end();

    out.Body.on("error", (err) => {
      log("error", `Streaming s3://${bucket}/${key} failed`, err);
      res.destroy(err);
    });
    res.on("close", () => out.Body.destroy && out.Body.destroy());
    out.Body.pipe(res);
  };
}

module.exports = {
  onceInit: (s) => {
    if (!process.env.MISSIONS_S3_URI) return;
    const where = parseUri(process.env.MISSIONS_S3_URI);
    if (!where) {
      log("error", `MISSIONS_S3_URI must look like s3://bucket/prefix/; plugin not mounted.`);
      return;
    }
    let checkMission;
    try {
      ({ checkMissionFileViewingPermission: checkMission } = require(path.resolve(
        __dirname,
        "../../../core/backend/Config/routes/configs"
      )));
    } catch (err) {
      checkMission = null;
    }
    if (typeof checkMission !== "function") {
      // Without MMGIS's mission check this would serve every mission's files to anyone
      // who can see the site, so refuse to mount rather than run unchecked.
      log("error", "MMGIS's mission-viewing check was not found; plugin not mounted.");
      return;
    }
    const { S3Client } = require("@aws-sdk/client-s3");
    const region = process.env.MISSIONS_S3_REGION || process.env.AWS_REGION || undefined;
    const client = new S3Client(region ? { region } : {});
    const maxAge = Math.max(0, parseInt(process.env.MISSIONS_S3_MAX_AGE, 10) || 3600);

    s.app.use(
      s.ROOT_PATH + "/Missions",
      s.authorize("site.view"),
      checkMission((req, res) => res.sendStatus(403)),
      handler(client, where.bucket, where.prefix, maxAge)
    );
    log("info", `Serving missing mission files from s3://${where.bucket}/${where.prefix}`);
  },
  onceStarted: () => {},
  onceSynced: () => {},
  // exported for tests
  _parseUri: parseUri,
  _keyFor: keyFor,
};

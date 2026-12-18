# S3MissionFiles

Serves mission files that are not on disk from an S3 prefix. A relative URL in a mission, such
as an image named in a GeoJSON property (`"photo": "media/photos/x.jpg"`), resolves to
`/Missions/<mission>/media/photos/x.jpg`. With this plugin that request is answered from S3
when the file is not in the server's own `Missions/` folder, and the mission's access control
still applies.

It is meant for servers whose `Missions/` folder does not persist or cannot hold the files,
such as a container on AWS Fargate, where an S3 bucket cannot be mounted as a filesystem.

```
/Missions/<mission>/<path>   ->   <MISSIONS_S3_URI><mission>/<path>
```

## Behaviour

- **Files on disk win.** MMGIS mounts its own `/Missions` route before any backend plugin, and
  that route falls through when a file is missing. Only those requests reach this plugin.
- **Access control is MMGIS's.** A request has already passed the site login and MMGIS's
  mission-viewing check, and the plugin applies that check again itself. It refuses to mount if
  it cannot find that check, rather than serve files unchecked.
- **Read-only and stateless.** `GET` and `HEAD` only. Each file is streamed from S3; nothing is
  kept on the server.
- **The browser caches.** Responses carry `Cache-Control: private, max-age=<MISSIONS_S3_MAX_AGE>`
  plus S3's `ETag` and `Last-Modified`, and `If-None-Match` / `If-Modified-Since` are forwarded,
  so a revalidation costs a 304. `private` keeps shared caches from holding a restricted file.
- **Range requests** are forwarded (206), for large files and media.
- A key that is missing, or that the server's role may not read, gets MMGIS's own 404. Paths
  with `..` or empty segments are never sent to S3.

## Setup

1. Put files under the prefix, laid out like `Missions/`:
   ```
   aws s3 cp x.jpg s3://my-bucket/missions/MyMission/media/photos/x.jpg
   ```
   Give images their `Content-Type` (`aws s3 cp` guesses it from the extension).
2. Set `MISSIONS_S3_URI=s3://my-bucket/missions/` and restart MMGIS.
3. Give the server read access: `s3:GetObject` on `my-bucket/missions/*`, plus `s3:ListBucket`
   on the bucket so a missing key is a 404 rather than a 403. On ECS, the task role; any source
   in the AWS default credential chain works.
4. Reference files by relative path in the mission, for example a GeoJSON property
   `"photo": "media/photos/x.jpg"`.

| Variable | Meaning | Default |
|---|---|---|
| `MISSIONS_S3_URI` | `s3://bucket/prefix/` mirroring `Missions/`. Unset disables the plugin | unset |
| `MISSIONS_S3_MAX_AGE` | Seconds the browser may reuse a file before revalidating | `3600` |
| `MISSIONS_S3_REGION` | The bucket's region, if not `AWS_REGION` | `AWS_REGION` |

## Installation

Place this repository (or this plugin's folder within a container) under the MMGIS
checkout's `plugins/` before building, as with any plugin in this collection. Its one npm
dependency, `@aws-sdk/client-s3`, is installed by the build from `plugin.json`.

## Limits

- Files are listed nowhere: MMGIS features that enumerate a mission folder (such as the
  `_time_` directory lookup) see only the local disk.
- Requires MMGIS 5.5 or later, whose `/Missions` route applies the mission-viewing check.

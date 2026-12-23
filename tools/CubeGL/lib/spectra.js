/**
 * Reads the "spectra" side-channel group a store may carry: the native-grid,
 * spectral-major copy of the same variable the rendered pyramid resamples from
 * (ported from the tanager-*-gl.html pages of
 * github.com/Originaljsx/zarr-leaflet-viewers). Two geo-metadata conventions
 * are seen in the wild, so both are supported:
 *  - legacy (tanager stores): `group.attrs.GeoTransform`, the GDAL 6-tuple
 *    `originX resX 0 originY 0 -resY` on cell edges, plus `group.attrs.proj4`.
 *  - newer (EMIT and anything using the Zarr layer type's own
 *    `spatial:*` convention, see zarr-source.js's `extentFromTransform`):
 *    `group.attrs['spatial:transform']` = `[xStep, 0, xOrigin, 0, yStep, yOrigin]`,
 *    `group.attrs['spatial:registration']` ('pixel'=edge default, or 'point'/
 *    'centre'), `group.attrs['proj:code']`.
 */
import * as zarr from 'zarrita'
import proj4 from 'proj4'

export async function loadSpectra(root, groupPath, variable) {
    const group = await zarr.open(await root.resolve(groupPath), {
        kind: 'group',
    })
    const arr = await zarr.open(await root.resolve(`${groupPath}/${variable}`), {
        kind: 'array',
    })
    const attrs = group.attrs ?? {}
    const [, ny, nx] = arr.shape

    let left, top, resX, resY

    if (attrs['spatial:transform']) {
        const [xStep, , xOrigin, , yStep, yOrigin] = attrs['spatial:transform']
        const centreRegistered =
            attrs['spatial:registration'] === 'point' ||
            attrs['spatial:registration'] === 'centre'
        left = centreRegistered ? xOrigin - xStep / 2 : xOrigin
        top = centreRegistered ? yOrigin - yStep / 2 : yOrigin
        resX = Math.abs(xStep)
        resY = Math.abs(yStep)
    } else {
        const gt = String(attrs.GeoTransform ?? '')
            .trim()
            .split(/\s+/)
            .map(Number)
        const [gtLeft, gtResX, , gtTop, , gtNegResY] = gt
        left = gtLeft
        top = gtTop
        resX = gtResX
        resY = Math.abs(gtNegResY)
    }

    if (![left, top, resX, resY].every(Number.isFinite)) {
        throw new Error(
            `spectra group "${groupPath}" has no usable geo-transform in its attrs`
        )
    }

    const nativeCode = attrs['proj:code'] ?? attrs.proj4 ?? 'EPSG:4326'
    const proj = proj4('EPSG:4326', nativeCode)
    const grid = { left, top, resX, resY, ny, nx, proj }
    return { arr, grid }
}

/** Map bounds -> a cell window on the native spectra grid, capped and clamped. */
export function cellWindow(bounds, grid, maxCells) {
    const { left, resX, top, resY, ny, nx } = grid
    const corners = [
        [bounds.getWest(), bounds.getSouth()],
        [bounds.getWest(), bounds.getNorth()],
        [bounds.getEast(), bounds.getSouth()],
        [bounds.getEast(), bounds.getNorth()],
    ]
    const proj = grid.proj
    const xs = [],
        ys = []
    for (const [lng, lat] of corners) {
        const [x, y] = proj.forward([lng, lat])
        xs.push(x)
        ys.push(y)
    }
    let c0 = Math.floor((Math.min(...xs) - left) / resX)
    let c1 = Math.ceil((Math.max(...xs) - left) / resX)
    let r0 = Math.floor((top - Math.max(...ys)) / resY)
    let r1 = Math.ceil((top - Math.min(...ys)) / resY)
    c0 = Math.max(0, Math.min(nx - 1, c0))
    c1 = Math.max(c0 + 1, Math.min(nx, c1))
    r0 = Math.max(0, Math.min(ny - 1, r0))
    r1 = Math.max(r0 + 1, Math.min(ny, r1))
    let clipped = false
    if (c1 - c0 > maxCells) {
        const m = (c0 + c1) >> 1
        c0 = m - (maxCells >> 1)
        c1 = c0 + maxCells
        clipped = true
    }
    if (r1 - r0 > maxCells) {
        const m = (r0 + r1) >> 1
        r0 = m - (maxCells >> 1)
        r1 = r0 + maxCells
        clipped = true
    }
    return { r0, r1, c0, c1, clipped }
}

/** Cell window -> its true footprint (native grid corners back to lat/lng), as [[south,west],[north,east]]. */
export function windowBounds({ r0, r1, c0, c1 }, grid) {
    const { left, resX, top, resY } = grid
    const sw = grid.proj.inverse([left + c0 * resX, top - r1 * resY])
    const ne = grid.proj.inverse([left + c1 * resX, top - r0 * resY])
    return [
        [sw[1], sw[0]],
        [ne[1], ne[0]],
    ]
}

export function percentiles(data, lo, hi) {
    const stride = Math.max(1, Math.floor(data.length / 400000))
    const sample = []
    for (let i = 0; i < data.length; i += stride) {
        const v = data[i]
        if (Number.isFinite(v)) sample.push(v)
    }
    if (!sample.length) return null
    sample.sort((a, b) => a - b)
    const at = (p) =>
        sample[Math.min(sample.length - 1, Math.floor(p * (sample.length - 1)))]
    return [at(lo), at(hi)]
}

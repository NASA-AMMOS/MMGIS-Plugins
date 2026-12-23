import React, { useEffect, useRef, useState, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import * as zarr from 'zarrita'

import ToolController_ from '@basics/ToolController_/ToolController_'
import L_ from '@basics/Layers_/Layers_'
import Map_ from '@basics/Map_/Map_'
import L from 'leaflet'
import { data as colormapData } from '@external/js-colormaps/js-colormaps.js'
import { IconButton, Button, Select, Slider } from '@design/components'

import { ImageCube } from './lib/cube-gl.js'
import { loadSpectra, cellWindow, windowBounds, percentiles } from './lib/spectra.js'

import './CubeGLTool.css'

const MAX_CUBE = 256
const COLORMAP_NAMES = [
    'viridis', 'magma', 'inferno', 'plasma', 'cividis', 'turbo',
    'bone', 'gray', 'Greys', 'RdBu_r', 'coolwarm',
]
const CAP_RGB_NM = [1000, 700, 500]
const CAP_GAMMA = 2

function colorsFor(name) {
    let cmapName = name || 'viridis'
    let reverse = false
    if (cmapName.endsWith('_r')) {
        reverse = true
        cmapName = cmapName.slice(0, -2)
    }
    const colors = colormapData[cmapName]?.colors || colormapData.viridis.colors
    return reverse ? [...colors].reverse() : colors
}

/** The mission's currently-on zarr layer, if any -- what the cube reads from. */
function findActiveZarrLayer() {
    for (const name in L_.layers.on) {
        if (
            L_.layers.on[name] === true &&
            L_.layers.data[name]?.type === 'zarr'
        ) {
            const instance = L_.layers.layer[name]
            if (instance) return { name, layerObj: L_.layers.data[name], instance }
        }
    }
    return null
}

function buildCapImage(data, nx, ny, nz, bandStep, wavelengths, nearestBand) {
    const planes = CAP_RGB_NM.map((nm) =>
        Math.min(nz - 1, Math.round(nearestBand(nm) / bandStep))
    )
    const rgba = new Uint8Array(nx * ny * 4).fill(255)
    planes.forEach((z, channel) => {
        const plane = data.subarray(z * ny * nx, (z + 1) * ny * nx)
        const range = percentiles(plane, 0.02, 0.98) ?? [0, 1]
        const span = Math.max(1e-9, range[1] - range[0])
        for (let i = 0; i < ny * nx; i++) {
            const v = plane[i]
            if (!Number.isFinite(v)) {
                rgba[i * 4 + 3] = 0
                continue
            }
            const t = Math.min(1, Math.max(0, (v - range[0]) / span))
            rgba[i * 4 + channel] = Math.round(255 * Math.pow(t, 1 / CAP_GAMMA))
        }
    })
    return rgba
}

function CubeGLPanel() {
    const canvasRef = useRef(null)
    const cubeRef = useRef(null)
    const mapBoxRef = useRef(null)
    const dragRef = useRef(null)
    const wavelengthsRef = useRef([])
    const cubeVolumeRef = useRef(null)
    const scrubTimerRef = useRef(null)
    // Numbers the latest layer lookup and cube read: a slower, older one must
    // not replace a newer one, or touch the panel after it has closed.
    const refreshIdRef = useRef(0)
    const readIdRef = useRef(0)

    const [active, setActive] = useState(null) // { name, layerObj, instance }
    const [spectra, setSpectra] = useState(null) // { arr, grid }
    const [status, setStatus] = useState('looking for an active Zarr layer…')
    const [selecting, setSelecting] = useState(false)
    const [hasCube, setHasCube] = useState(false)
    const [cubeStat, setCubeStat] = useState('draw a box on the map to load a cube')
    const [colormap, setColormap] = useState('viridis')
    const [mode, setMode] = useState('composite')
    const [opacity, setOpacity] = useState(1)
    const [density, setDensity] = useState(0.6)
    const [threshold, setThreshold] = useState(0)
    const [clip, setClip] = useState([0, 1])
    const [cap, setCap] = useState('auto')
    const [scrubbing, setScrubbing] = useState(false)

    const nearestBand = useCallback((nm) => {
        const wl = wavelengthsRef.current
        let best = 0,
            bestD = Infinity
        for (let i = 0; i < wl.length; i++) {
            const d = Math.abs(wl[i] - nm)
            if (d < bestD) {
                bestD = d
                best = i
            }
        }
        return best
    }, [])

    const effectiveCap = useCallback(
        (capSel, clipRange) => {
            if (capSel !== 'auto') return capSel
            const [lo, hi] = clipRange
            return Math.min(1, Math.max(lo, hi)) < 0.999 ? 'band' : 'none'
        },
        []
    )

    // --- resolve the active zarr layer + its spectra side-channel ---
    const refresh = useCallback(async () => {
        const id = ++refreshIdRef.current
        const found = findActiveZarrLayer()
        if (!found) {
            setActive(null)
            setSpectra(null)
            setStatus('no active Zarr layer. Turn one on in Layers.')
            return
        }
        setActive(found)
        setStatus(`reading "${found.layerObj.display_name || found.name}"…`)
        try {
            await found.instance.readyPromise
            if (id !== refreshIdRef.current) return
            const source = found.instance.source
            wavelengthsRef.current = source.attrs?.wavelengths_nm ?? []
            const groupPath = source.attrs?.spectra_group
            if (!groupPath) {
                setSpectra(null)
                setStatus('layer has no spectra side-channel -- cube unavailable')
                return
            }
            const variable = found.layerObj.variables?.zarr?.variable
            const s = await loadSpectra(source.root, groupPath, variable)
            if (id !== refreshIdRef.current) return
            setSpectra(s)
            setStatus(`ready -- draw a box on "${found.layerObj.display_name || found.name}"`)
        } catch (err) {
            if (id !== refreshIdRef.current) return
            console.warn('CubeGLTool: failed to read spectra side-channel', err)
            setSpectra(null)
            setStatus('failed to read spectra side-channel (see console)')
        }
    }, [])

    useEffect(() => {
        refresh()
        L_.subscribeOnLayerToggle('CubeGLTool', refresh)
        return () => {
            refreshIdRef.current++
            L_.unsubscribeOnLayerToggle('CubeGLTool')
        }
    }, [refresh])

    // --- cube instance lifecycle ---
    useEffect(() => {
        if (!canvasRef.current) return
        try {
            cubeRef.current = new ImageCube(canvasRef.current)
        } catch (err) {
            console.warn('CubeGLTool: cannot create the cube renderer', err)
            setCubeStat('this browser cannot draw the cube (WebGL2 is required)')
            return
        }
        cubeRef.current.setColormap(colorsFor(colormap))
        const ro = new ResizeObserver(() => cubeRef.current?.draw())
        ro.observe(canvasRef.current)
        return () => {
            ro.disconnect()
            readIdRef.current++
            cubeRef.current?.dispose()
            cubeRef.current = null
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    useEffect(() => {
        cubeRef.current?.setColormap(colorsFor(colormap))
    }, [colormap])

    // --- box drawing on the map ---
    const setSelectingMode = useCallback((on) => {
        setSelecting(on)
        const map = Map_.map
        if (!map) return
        if (on) {
            map.dragging.disable()
            map.boxZoom.disable()
        } else {
            map.dragging.enable()
            map.boxZoom.enable()
        }
    }, [])

    const loadCube = useCallback(
        async (bounds) => {
            if (!spectra) {
                setCubeStat('no spectra group in this store')
                return
            }
            if (!cubeRef.current) return
            const map = Map_.map
            const win = cellWindow(bounds, spectra.grid, MAX_CUBE)
            const { r0, r1, c0, c1 } = win
            const nr = r1 - r0,
                nc = c1 - c0
            // A box off the grid is clamped to a single cell at its edge.
            if (nr < 2 || nc < 2) {
                setCubeStat(
                    'no cube there: the box is outside the spectra grid, or under 2 cells across'
                )
                return
            }
            const id = ++readIdRef.current
            const chunk = spectra.arr.chunks ?? [wavelengthsRef.current.length || 200, 16, 16]
            const nChunks =
                Math.ceil(nr / chunk[1]) *
                Math.ceil(nc / chunk[2]) *
                Math.ceil(spectra.arr.shape[0] / chunk[0])

            if (mapBoxRef.current) {
                map.removeLayer(mapBoxRef.current)
                mapBoxRef.current = null
            }
            mapBoxRef.current = L.rectangle(windowBounds(win, spectra.grid), {
                color: '#38bdf8',
                weight: 1.5,
                fill: false,
                dashArray: '4 3',
            }).addTo(map)

            setHasCube(true)
            setCubeStat(
                `reading ${nr} x ${nc} cells x ${spectra.arr.shape[0]} bands (${nChunks} chunk${
                    nChunks === 1 ? '' : 's'
                })…`
            )
            const started = performance.now()
            let out
            try {
                out = await zarr.get(spectra.arr, [
                    zarr.slice(null),
                    zarr.slice(r0, r1),
                    zarr.slice(c0, c1),
                ])
            } catch (err) {
                if (id !== readIdRef.current) return
                console.error(err)
                setCubeStat('cube read failed (see console)')
                return
            }
            if (id !== readIdRef.current) return
            const seconds = (performance.now() - started) / 1000

            let [nz, ny, nx] = out.shape
            let data =
                out.data instanceof Float32Array
                    ? out.data
                    : Float32Array.from(out.data, Number)
            const view = cubeRef.current
            let bandStep = 1
            if (nz > view.maxDim) {
                bandStep = Math.ceil(nz / view.maxDim)
                const kept = Math.floor(nz / bandStep)
                const thinned = new Float32Array(kept * ny * nx)
                for (let z = 0; z < kept; z++) {
                    thinned.set(
                        data.subarray(z * bandStep * ny * nx, (z * bandStep + 1) * ny * nx),
                        z * ny * nx
                    )
                }
                data = thinned
                nz = kept
            }

            const range = percentiles(data, 0.02, 0.98) ?? [0, 0.5]
            const full = percentiles(data, 0, 0.999) ?? range
            const maxImage = new Float32Array(nx * ny).fill(-Infinity)
            for (let z = 0; z < nz; z++) {
                const plane = z * ny * nx
                for (let i = 0; i < ny * nx; i++) {
                    const v = data[plane + i]
                    if (v > maxImage[i]) maxImage[i] = v
                }
            }
            const rangeMip = percentiles(maxImage, 0.02, 0.98) ?? range
            cubeVolumeRef.current = { nx, ny, nz, bandStep, range, rangeMip, full }

            view.setVolume(data, { nx, ny, nz })
            view.setCapImage(
                buildCapImage(data, nx, ny, nz, bandStep, wavelengthsRef.current, nearestBand),
                { nx, ny }
            )
            view.setStyle({
                clim: mode === 'mip' ? rangeMip : range,
                threshold: -Infinity,
                cap: effectiveCap(cap, [0, 1]),
                crop: { min: [0, 0, 0], max: [1, 1, 1] },
            })
            setClip([0, 1])
            setThreshold(0)

            // From the footprint: the grid's own units may be degrees.
            const [[south, west], [, east]] = windowBounds(win, spectra.grid)
            const km = (
                L.latLng(south, west).distanceTo(L.latLng(south, east)) / 1000
            ).toFixed(1)
            const mb = ((data.length * 4) / 1e6).toFixed(0)
            setCubeStat(
                `${nx} × ${ny} cells (~${km} km) × ${nz} bands` +
                    `${bandStep > 1 ? ` (every ${bandStep}${bandStep === 2 ? 'nd' : 'th'})` : ''}` +
                    ` · ${mb} MB · ${seconds.toFixed(1)} s` +
                    `${win.clipped ? ' · box trimmed to ' + MAX_CUBE + ' cells' : ''}`
            )
        },
        [spectra, mode, cap, effectiveCap, nearestBand]
    )

    useEffect(() => {
        const map = Map_.map
        if (!map) return

        const onDown = (e) => {
            if (!selecting) return
            dragRef.current = { start: e.latlng, rect: null }
            dragRef.current.rect = L.rectangle(L.latLngBounds(e.latlng, e.latlng), {
                color: '#38bdf8',
                weight: 1,
                fill: true,
                fillOpacity: 0.08,
            }).addTo(map)
        }
        const onMove = (e) => {
            if (dragRef.current?.rect) {
                dragRef.current.rect.setBounds(L.latLngBounds(dragRef.current.start, e.latlng))
            }
        }
        const onUp = (e) => {
            if (!dragRef.current?.rect) return
            const bounds = L.latLngBounds(dragRef.current.start, e.latlng)
            map.removeLayer(dragRef.current.rect)
            dragRef.current = null
            setSelectingMode(false)
            if (
                map
                    .latLngToContainerPoint(bounds.getNorthEast())
                    .distanceTo(map.latLngToContainerPoint(bounds.getSouthWest())) < 12
            )
                return
            loadCube(bounds)
        }

        map.on('mousedown', onDown)
        map.on('mousemove', onMove)
        map.on('mouseup', onUp)
        return () => {
            map.off('mousedown', onDown)
            map.off('mousemove', onMove)
            map.off('mouseup', onUp)
            if (dragRef.current?.rect) map.removeLayer(dragRef.current.rect)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selecting, loadCube])

    // Unwind map state + drawn box when the tool closes.
    useEffect(() => {
        return () => {
            const map = Map_.map
            if (!map) return
            map.dragging.enable()
            map.boxZoom.enable()
            if (mapBoxRef.current) map.removeLayer(mapBoxRef.current)
            if (scrubTimerRef.current) clearInterval(scrubTimerRef.current)
        }
    }, [])

    // Native-grid resolution is meters for a projected store, degrees for a
    // geographic one -- rather than guess units, project the map centre into
    // native row/col space and window a fixed cell count around it there.
    const boxAtCentre = useCallback(() => {
        if (!spectra) return
        const map = Map_.map
        const c = map.getCenter()
        const { grid } = spectra
        const [x, y] = grid.proj.forward([c.lng, c.lat])
        const col = (x - grid.left) / grid.resX
        const row = (grid.top - y) / grid.resY
        const half = (MAX_CUBE * 0.75) / 2
        const win = {
            r0: Math.max(0, Math.floor(row - half)),
            r1: Math.min(grid.ny, Math.ceil(row + half)),
            c0: Math.max(0, Math.floor(col - half)),
            c1: Math.min(grid.nx, Math.ceil(col + half)),
        }
        const [sw, ne] = windowBounds(win, grid)
        loadCube(L.latLngBounds(sw, ne))
    }, [spectra, loadCube])

    // --- style patches ---
    useEffect(() => {
        cubeRef.current?.setStyle({ opacity })
    }, [opacity])
    useEffect(() => {
        cubeRef.current?.setStyle({ density })
    }, [density])
    useEffect(() => {
        if (!cubeVolumeRef.current) return
        const off = threshold <= 0
        cubeRef.current?.setStyle({ threshold: off ? -Infinity : threshold * cubeVolumeRef.current.full[1] })
    }, [threshold])
    useEffect(() => {
        let [lo, hi] = clip
        if (lo > hi) [lo, hi] = [hi, lo]
        cubeRef.current?.setStyle({ crop: { min: [0, 0, lo], max: [1, 1, hi] }, cap: effectiveCap(cap, [lo, hi]) })
    }, [clip, cap, effectiveCap])
    useEffect(() => {
        if (!cubeVolumeRef.current) return
        const clim = mode === 'mip' ? cubeVolumeRef.current.rangeMip : cubeVolumeRef.current.range
        cubeRef.current?.setStyle({ mode, clim })
        if (mode === 'slices') {
            setScrubbing(false)
            if (scrubTimerRef.current) clearInterval(scrubTimerRef.current)
            setThreshold(0)
        }
    }, [mode])

    const toggleScrub = useCallback(() => {
        if (scrubbing) {
            clearInterval(scrubTimerRef.current)
            setScrubbing(false)
            return
        }
        if (!cubeVolumeRef.current) return
        setScrubbing(true)
        const step = 1 / (cubeVolumeRef.current.nz - 1)
        scrubTimerRef.current = setInterval(() => {
            setClip(([lo, hi]) => {
                let nextHi = hi + step
                if (nextHi > 1) nextHi = lo
                return [lo, nextHi]
            })
        }, 60)
    }, [scrubbing])

    const cubeNm = (fraction) => {
        const v = cubeVolumeRef.current
        if (!v) return undefined
        const idx = Math.min(v.nz - 1, Math.max(0, Math.round(fraction * (v.nz - 1))))
        return wavelengthsRef.current[idx * v.bandStep]
    }
    const [clipLo, clipHi] = clip
    const clipLabel = (() => {
        const loNm = cubeNm(clipLo),
            hiNm = cubeNm(clipHi)
        if (loNm === undefined) return ''
        return clipHi - clipLo < 0.004
            ? `${hiNm.toFixed(1)} nm`
            : `${loNm.toFixed(1)} – ${hiNm.toFixed(1)} nm`
    })()

    return (
        <div className="cubeGLTool">
            <div className="mmgisToolHeader">
                <div>
                    <div>
                        <div className="mmgisToolTitle">3D Image Cube</div>
                    </div>
                    <div>
                        <IconButton
                            size="sm"
                            onClick={() => ToolController_.closeActiveTool()}
                            title="Close Tool"
                        >
                            <i className="mdi mdi-close mdi-18px" />
                        </IconButton>
                    </div>
                </div>
            </div>
            <div className="cubeGLTool_content">
                <div className="cubeGLTool_status">{status}</div>

                <div className="cubeGLTool_row">
                    <Button
                        variant={selecting ? 'primary' : 'secondary'}
                        size="sm"
                        disabled={!spectra}
                        onClick={() => setSelectingMode(!selecting)}
                    >
                        Draw a box
                    </Button>
                    <Button variant="secondary" size="sm" disabled={!spectra} onClick={boxAtCentre}>
                        Box at centre
                    </Button>
                </div>

                <canvas ref={canvasRef} className="cubeGLTool_canvas" />
                <div className="cubeGLTool_stat">{cubeStat}</div>

                {hasCube && (
                    <>
                        <label className="cubeGLTool_label">
                            colormap
                            <Select
                                value={colormap}
                                onValueChange={setColormap}
                                options={COLORMAP_NAMES.map((n) => ({ value: n, label: n }))}
                            />
                        </label>

                        <label className="cubeGLTool_label">
                            render
                            <Select
                                value={mode}
                                onValueChange={setMode}
                                options={[
                                    { value: 'composite', label: 'volume (composite)' },
                                    { value: 'mip', label: 'max intensity' },
                                    { value: 'slices', label: 'orthogonal slices' },
                                ]}
                            />
                        </label>

                        <label className="cubeGLTool_label">
                            opacity {Math.round(opacity * 100)}%
                            <Slider value={opacity} onValueChange={setOpacity} min={0.1} max={1} step={0.05} />
                        </label>

                        {mode === 'composite' && (
                            <label className="cubeGLTool_label">
                                density {density.toFixed(2)}
                                <Slider value={density} onValueChange={setDensity} min={0.05} max={2} step={0.05} />
                            </label>
                        )}

                        {mode !== 'slices' && (
                            <label className="cubeGLTool_label">
                                threshold {threshold <= 0 ? 'off' : threshold.toFixed(3)}
                                <Slider value={threshold} onValueChange={setThreshold} min={0} max={1} step={0.005} />
                            </label>
                        )}

                        {mode !== 'slices' && (
                            <div className="cubeGLTool_clipfs">
                                <div className="cubeGLTool_cliplegend">
                                    band clip <span className="cubeGLTool_cliplabel">{clipLabel}</span>
                                </div>
                                <div className="cubeGLTool_dual">
                                    <input
                                        type="range"
                                        min="0"
                                        max="1"
                                        step="0.002"
                                        value={clipLo}
                                        onChange={(e) => setClip([parseFloat(e.target.value), clipHi])}
                                    />
                                    <input
                                        type="range"
                                        min="0"
                                        max="1"
                                        step="0.002"
                                        value={clipHi}
                                        onChange={(e) => setClip([clipLo, parseFloat(e.target.value)])}
                                    />
                                </div>
                                <div className="cubeGLTool_row">
                                    <label className="cubeGLTool_label" style={{ flex: 1, margin: 0 }}>
                                        top cap
                                        <Select
                                            value={cap}
                                            onValueChange={setCap}
                                            options={[
                                                { value: 'auto', label: 'auto (band once cut)' },
                                                { value: 'none', label: 'none' },
                                                { value: 'band', label: 'band at the cut' },
                                                { value: 'rgb', label: 'RGB 1000/700/500 nm' },
                                            ]}
                                        />
                                    </label>
                                    <Button variant={scrubbing ? 'primary' : 'secondary'} size="sm" onClick={toggleScrub}>
                                        {scrubbing ? 'stop' : 'scrub ▶'}
                                    </Button>
                                </div>
                            </div>
                        )}

                        <div className="cubeGLTool_hint">
                            drag to rotate &middot; wheel to zoom &middot; z axis is wavelength
                        </div>
                    </>
                )}
            </div>
        </div>
    )
}

let CubeGLTool = {
    height: 0,
    width: 320,
    _root: null,

    make: function () {
        const toolPanel = document.getElementById('toolPanel')
        if (toolPanel) toolPanel.innerHTML = ''

        CubeGLTool._root = createRoot(toolPanel)
        CubeGLTool._root.render(<CubeGLPanel />)
    },

    destroy: function () {
        if (CubeGLTool._root) {
            CubeGLTool._root.unmount()
            CubeGLTool._root = null
        }
    },
}

export default CubeGLTool

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, join, resolve } = require('node:path')
const { test } = require('node:test')

const core = resolve(__dirname, '../core/cover.ps1')
const batch = resolve(__dirname, '../W3F7-Video-Cover.bat')
const systemPowerShell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

function command(exe, args, options = {}) {
  const result = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024, ...options })
  assert.ifError(result.error)
  return result
}

function ffmpeg(...args) {
  const result = command('ffmpeg.exe', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args])
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function probe(file, options = []) {
  const result = command('ffprobe.exe', ['-v', 'error', ...options, '-of', 'json', file])
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function exportCover(video, cover, outputDirectory, mode, embeddedFormat, failure) {
  const result = command(systemPowerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', core, '-Json'], {
    env: { ...process.env, W3F7_MEDIA_REQUEST: JSON.stringify({ operation: 'export', video, cover, outputDirectory, mode, embeddedFormat }) },
  })
  const events = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  const last = events.at(-1)
  if (failure) {
    assert.equal(result.status, 1, result.stderr)
    assert.equal(last.type, 'error')
    assert.match(last.message, failure)
    assert.ok(!readdirSync(outputDirectory).some(name => name.startsWith('.w3f7-')))
    return
  }
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(last.type, 'result')
  assert.ok(existsSync(last.path))
  return last.path
}

const videoTrack = info => info.streams.find(stream => stream.codec_type === 'video' && !stream.disposition.attached_pic)
const attached = info => info.streams.filter(stream => stream.disposition.attached_pic)
const readInfo = path => probe(path, ['-show_streams', '-show_chapters'])
const timeOf = frame => Number(frame.best_effort_timestamp_time)
const chapterTimes = timeline => timeline.map(({ start_time, end_time, tags }) => [start_time, end_time, tags.title])
function streamHash(path, stream) {
  const output = ffmpeg('-i', path, '-map', '0:' + stream.index, '-c', 'copy', '-f', 'streamhash', '-hash', 'SHA256', '-')
  // FFmpeg 9.1 adds container metadata in comment lines. Compare the one mapped payload.
  const rows = output.trim().split(/\r?\n/).filter(line => !line.startsWith('#'))
  assert.equal(rows.length, 1, output)
  // For rotated video keep the optional side-data checksums in the comparison too.
  const [payload, ...sideData] = rows[0].split(/,\s*(?=S=)/)
  const match = /^0,\s*(?:[a-z],\s*SHA256=|\d+,\s*)([a-f0-9]{64})$/i.exec(payload)
  assert.ok(match, output)
  for (const entry of sideData) assert.match(entry, /^S=\d+(?:,\s*\d+,\s*[a-f0-9]{64})+$/i)
  return [match[1], ...sideData].join(',').replace(/\s/g, '').toLowerCase()
}

function videoFrames(path, index) {
  return probe(path, ['-select_streams', String(index), '-show_frames', '-show_entries', 'frame=key_frame,best_effort_timestamp_time']).frames
}

function framePixels(file, index, count) {
  const result = command('ffmpeg.exe', ['-v', 'error', '-i', file, '-map', '0:' + index, '-frames:v', String(count),
    '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-c:v', 'rawvideo', '-threads:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
  assert.equal(result.status, 0, result.stderr.toString())
  return result.stdout
}

function pixelDifference(a, b) {
  assert.equal(a.length, b.length)
  return a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / a.length
}

function subtitlePackets(path, index) {
  return probe(path, ['-select_streams', String(index), '-show_packets', '-show_data_hash', 'sha256']).packets
    .filter(packet => Number(packet.size) > 2)
}

function checkFrameSequence(source, output, coverAtSameSize) {
  const input = videoTrack(readInfo(source))
  const result = videoTrack(readInfo(output))
  const sourceFrames = videoFrames(source, input.index)
  const resultFrames = videoFrames(output, result.index)
  assert.equal(resultFrames.length, sourceFrames.length + 1)
  assert.equal(result.codec_name, 'h264')
  assert.equal(result.codec_tag_string, 'avc1')
  assert.equal(resultFrames[0].key_frame, 1)
  assert.equal(timeOf(resultFrames[0]), 0)
  const offset = timeOf(resultFrames[1])
  assert.ok(offset > 0)
  for (const [index, frame] of sourceFrames.entries()) {
    assert.ok(Math.abs(timeOf(resultFrames[index + 1]) - timeOf(frame) + timeOf(sourceFrames[0]) - offset) < 0.000003)
  }
  const size = result.width * result.height * 3
  const frames = framePixels(output, result.index, 2)
  assert.ok(pixelDifference(frames.subarray(size), framePixels(source, input.index, 1)) < 8, 'second frame shows the first source picture after re-encoding')
  if (coverAtSameSize) {
    assert.ok(pixelDifference(frames.subarray(0, size), framePixels(coverAtSameSize, 0, 1)) < 8, 'first frame is the selected image')
  }
  return offset
}

test('MP4 cover modes and interactive BAT share the Windows export core', { skip: process.platform !== 'win32' }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'W3F7 首帧 验收-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const video = join(directory, '横屏样片.mp4')
  const cover = join(directory, '蓝色封面.png')
  const jpg = join(directory, '竖屏封面.jpg')
  const captions = join(directory, 'captions.srt')
  const chapters = join(directory, 'chapters.txt')
  writeFileSync(captions, '1\n00:00:00,100 --> 00:00:00,250\n第一条\n\n2\n00:00:00,350 --> 00:00:00,500\n第二条\n')
  writeFileSync(chapters, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=300\ntitle=第一章\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=300\nEND=600\ntitle=第二章\n')
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=0.6',
    '-f', 'lavfi', '-i', 'sine=frequency=392:sample_rate=48000:d=0.6', '-i', captions, '-f', 'ffmetadata', '-i', chapters,
    '-map', '0:v', '-map', '1:a', '-map', '2:s', '-map_chapters', '3', '-c:v', 'libx264', '-c:a', 'aac', '-c:s', 'mov_text',
    '-timecode', '01:00:00:00', video)
  ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=320x180', '-frames:v', '1', '-update', '1', cover)
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=90x160', '-frames:v', '1', '-update', '1', jpg)
  const original = readInfo(video)

  await t.test('PNG embedding preserves the original image, media streams, chapters and timecode', () => {
    const result = exportCover(video, cover, directory, 'embedded', 'png')
    assert.equal(basename(result), '横屏样片_cover.mp4')
    const info = readInfo(result)
    assert.equal(attached(info).length, 1)
    assert.equal(attached(info)[0].codec_name, 'png')
    assert.equal(streamHash(result, attached(info)[0]), streamHash(cover, { index: 0 }))
    for (const kind of ['audio', 'video', 'subtitle']) {
      assert.equal(streamHash(result, info.streams.find(x => x.codec_type === kind)), streamHash(video, original.streams.find(x => x.codec_type === kind)))
    }
    assert.deepEqual(chapterTimes(info.chapters), chapterTimes(original.chapters))
    assert.ok(info.streams.some(x => x.codec_tag_string === 'tmcd' && x.tags.timecode === '01:00:00:00'))
  })

  await t.test('default JPEG embedding converts only the cover and blends transparency onto black', () => {
    const transparent = join(directory, '透明封面.png')
    ffmpeg('-f', 'lavfi', '-i', 'color=c=red@0.0:s=161x91,format=rgba,drawbox=x=24:y=20:w=100:h=50:color=blue@1.0:t=fill:replace=1',
      '-frames:v', '1', '-update', '1', transparent)
    const sourceHash = createHash('sha256').update(readFileSync(video)).digest('hex')
    const result = exportCover(video, transparent, directory)
    assert.equal(basename(result), '横屏样片_cover_jpeg.mp4')
    const info = readInfo(result)
    const pictures = attached(info)
    assert.equal(pictures.length, 1)
    assert.deepEqual([pictures[0].codec_name, pictures[0].profile, pictures[0].width, pictures[0].height],
      ['mjpeg', 'Baseline', 161, 91])
    const pixels = framePixels(result, pictures[0].index, 1)
    assert.ok(pixels.subarray(0, 3).every(value => value < 10), 'transparent corner is black')
    assert.ok(pixels[(45 * pictures[0].width + 64) * 3 + 2] > 220, 'opaque blue region is preserved')
    for (const kind of ['audio', 'video', 'subtitle']) {
      const originalTrack = original.streams.find(stream => stream.codec_type === kind)
      assert.equal(streamHash(result, info.streams.find(stream => stream.codec_type === kind)), streamHash(video, originalTrack))
    }
    assert.deepEqual(videoFrames(result, videoTrack(info).index), videoFrames(video, videoTrack(original).index))
    assert.ok(framePixels(result, videoTrack(info).index, 1).equals(framePixels(video, videoTrack(original).index, 1)))
    assert.deepEqual(chapterTimes(info.chapters), chapterTimes(original.chapters))
    assert.equal(info.streams.find(stream => stream.codec_tag_string === 'tmcd').tags.timecode, '01:00:00:00')
    assert.equal(createHash('sha256').update(readFileSync(video)).digest('hex'), sourceHash)
    const pngResult = exportCover(video, transparent, directory, 'embedded', 'png')
    assert.equal(streamHash(pngResult, attached(readInfo(pngResult))[0]), streamHash(transparent, { index: 0 }))
  })

  await t.test('first-frame only inserts one frame and shifts audio, dialogue and chapters', () => {
    const result = exportCover(video, cover, directory, 'first-frame')
    assert.equal(basename(result), '横屏样片_firstframe.mp4')
    const info = readInfo(result)
    assert.equal(attached(info).length, 0)
    assert.ok(!info.streams.some(x => x.codec_tag_string === 'tmcd'))
    const delta = checkFrameSequence(video, result, cover)
    assert.ok(Math.abs(delta - 1 / 30) < 0.000002)
    const originalAudio = original.streams.find(x => x.codec_type === 'audio')
    const newAudio = info.streams.find(x => x.codec_type === 'audio')
    assert.equal(streamHash(result, newAudio), streamHash(video, originalAudio))
    const sourceSamples = videoFrames(video, originalAudio.index)
    const newSamples = videoFrames(result, newAudio.index)
    assert.ok(Math.abs(timeOf(newSamples[0]) - timeOf(sourceSamples[0]) - delta) < 0.00003)
    const subtitles = subtitlePackets(video, original.streams.find(x => x.codec_type === 'subtitle').index)
    const shiftedSubtitles = subtitlePackets(result, info.streams.find(x => x.codec_type === 'subtitle').index)
    assert.equal(shiftedSubtitles.length, subtitles.length)
    for (const [index, packet] of subtitles.entries()) {
      assert.equal(shiftedSubtitles[index].data_hash, packet.data_hash)
      assert.ok(Math.abs(Number(shiftedSubtitles[index].pts_time) - Number(packet.pts_time) - delta) < 0.001)
    }
    assert.equal(info.chapters.length, original.chapters.length + 1)
    assert.equal(info.chapters[0].tags.title, '封面帧')
    assert.ok(Math.abs(Number(info.chapters[0].end_time) - delta) < 0.001)
    for (const [index, chapter] of original.chapters.entries()) {
      const shifted = info.chapters[index + 1]
      assert.equal(shifted.tags.title, chapter.tags.title)
      assert.ok(Math.abs(Number(shifted.start_time) - Number(chapter.start_time) - delta) < 0.001)
      assert.ok(Math.abs(Number(shifted.end_time) - Number(chapter.end_time) - delta) < 0.001)
    }
  })

  await t.test('combined mode attaches either format without changing the AVC video or shifted tracks', () => {
    const first = join(directory, '横屏样片_firstframe.mp4')
    const firstInfo = readInfo(first)
    for (const [format, codec] of [['jpeg', 'mjpeg'], ['png', 'png']]) {
      const result = exportCover(video, cover, directory, 'both', format)
      const info = readInfo(result)
      assert.equal(attached(info).length, 1)
      const [picture] = attached(info)
      assert.equal(picture.codec_name, codec)
      if (format === 'jpeg') assert.equal(picture.profile, 'Baseline')
      else assert.equal(streamHash(result, picture), streamHash(cover, { index: 0 }))
      checkFrameSequence(video, result, cover)
      for (const kind of ['video', 'audio', 'subtitle']) {
        const track = info.streams.find(stream => stream.codec_type === kind && !stream.disposition.attached_pic)
        assert.equal(streamHash(result, track), streamHash(first, firstInfo.streams.find(stream => stream.codec_type === kind)))
      }
      assert.deepEqual(chapterTimes(info.chapters), chapterTimes(firstInfo.chapters))
    }
  })

  await t.test('combined mode replaces the old attachment and retains rotated VFR timing', () => {
    const unrotated = join(directory, '无声.mp4')
    const portrait = join(directory, '竖屏变帧率.mp4')
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=0.6', '-vf', 'select=not(eq(mod(n\\,3)\\,1))', '-fps_mode', 'passthrough', '-c:v', 'libx264', unrotated)
    ffmpeg('-display_rotation', '90', '-i', unrotated, '-i', cover, '-map', '0:v:0', '-map', '1:v:0',
      '-c', 'copy', '-disposition:v:1', 'attached_pic', portrait)
    const input = readInfo(portrait)
    const frameTimes = videoFrames(portrait, videoTrack(input).index).map(timeOf)
    assert.ok(new Set(frameTimes.slice(1).map((time, i) => Math.round((time - frameTimes[i]) * 1000))).size > 1)
    const both = exportCover(portrait, jpg, directory, 'both')
    assert.equal(basename(both), '竖屏变帧率_cover_firstframe.mp4')
    const info = readInfo(both)
    const main = videoTrack(info)
    assert.deepEqual([main.width, main.height], [160, 90])
    assert.ok(main.side_data_list.some(side => side.rotation === 90))
    assert.equal(info.streams.filter(stream => stream.codec_type === 'audio').length, 0)
    const pictures = attached(info)
    assert.equal(pictures.length, 1)
    assert.equal(pictures[0].codec_name, 'mjpeg')
    assert.equal(pictures[0].profile, 'Baseline')
    checkFrameSequence(portrait, both, jpg)
    const first = exportCover(portrait, jpg, directory, 'first-frame')
    assert.equal(attached(readInfo(first)).length, 0)
    checkFrameSequence(portrait, first, jpg)

    const delayed = join(directory, '竖屏变帧率有起始偏移.mp4')
    ffmpeg('-i', portrait, '-map', '0', '-c', 'copy', '-output_ts_offset', '1.25', delayed)
    const sourceTrack = videoTrack(readInfo(delayed))
    assert.ok(Number(sourceTrack.start_time) > 0)
    const oriented = join(directory, '带 EXIF 旋转.jpg')
    const plainJpeg = readFileSync(jpg)
    const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
    writeFileSync(oriented, Buffer.concat([plainJpeg.subarray(0, 2), exif, plainJpeg.subarray(2)]))
    const jpegResult = exportCover(delayed, oriented, directory, 'embedded', 'jpeg')
    const jpegInfo = readInfo(jpegResult)
    assert.equal(attached(jpegInfo).length, 1)
    const [updatedCover] = attached(jpegInfo)
    assert.deepEqual([updatedCover.width, updatedCover.height], [160, 90], 'JPEG applies the EXIF orientation')
    const resultTrack = videoTrack(jpegInfo)
    assert.deepEqual(resultTrack.side_data_list, sourceTrack.side_data_list)
    assert.equal(resultTrack.avg_frame_rate, sourceTrack.avg_frame_rate)
    assert.equal(streamHash(jpegResult, resultTrack), streamHash(delayed, sourceTrack))
    assert.deepEqual(videoFrames(jpegResult, resultTrack.index), videoFrames(delayed, sourceTrack.index))
    const pngResult = exportCover(delayed, oriented, directory, 'embedded', 'png')
    const [converted] = attached(readInfo(pngResult))
    assert.deepEqual([converted.codec_name, converted.width, converted.height], ['png', 160, 90])
  })

  await t.test('a remux failure cleans up the prepared JPEG and temporary MP4', () => {
    const incompatible = join(directory, '无法复制的音轨.mp4')
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=15:d=0.3', '-f', 'lavfi', '-i', 'sine=duration=0.3',
      '-c:v', 'libx264', '-c:a', 'pcm_mulaw', '-f', 'mov', incompatible)
    const originalBytes = readFileSync(incompatible)
    exportCover(incompatible, cover, directory, 'embedded', 'jpeg', /封装失败/)
    assert.ok(!existsSync(join(directory, '无法复制的音轨_cover_jpeg.mp4')))
    assert.ok(readFileSync(incompatible).equals(originalBytes))
  })

  await t.test('incompatible sources and invalid modes can be retried with the default', () => {
    const hdr = join(directory, 'HDR.mp4')
    ffmpeg('-i', video, '-map', '0:v:0', '-map_chapters', '-1', '-c:v', 'libx264',
      '-x264-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc', hdr)
    assert.equal(videoTrack(readInfo(hdr)).color_transfer, 'smpte2084')
    const before = readFileSync(hdr)
    exportCover(hdr, cover, directory, 'first-frame', undefined, /HDR/)
    exportCover(hdr, cover, directory, 'unsupported', undefined, /有效的封面方式/)
    exportCover(hdr, cover, directory, 'embedded', 'unsupported', /JPEG 或 PNG/)
    const result = exportCover(hdr, cover, directory, 'embedded')
    assert.equal(attached(readInfo(result)).length, 1)
    assert.ok(readFileSync(hdr).equals(before))
    assert.equal(basename(exportCover(hdr, cover, directory, 'embedded')), 'HDR_cover_jpeg_2.mp4')
  })

  await t.test('BAT displays three modes and prompts for format when embedding', () => {
    const batchDirectory = join(directory, 'BAT 成品')
    mkdirSync(batchDirectory)
    const batPath = join(batchDirectory, basename(batch))
    copyFileSync(batch, batPath)
    for (const [input, suffix, codec] of [
      ['\r\n\r\n', '_cover_jpeg', 'mjpeg'], ['1\r\n2\r\n', '_cover', 'png'], ['9\r\n2\r\n', '_firstframe'],
      ['3\r\n\r\n', '_cover_firstframe', 'mjpeg'], ['3\r\n2\r\n', '_cover_firstframe_2', 'png'],
    ]) {
      const result = command('cmd.exe', ['/d', '/s', '/c', '""' + batPath + '" "' + video + '" "' + cover + '""'], {
        windowsVerbatimArguments: true,
        input,
        env: { ...process.env, W3F7_NO_PAUSE: '1' },
      })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      assert.match(result.stdout, /https:\/\/github\.com\/PowerT-0704/)
      assert.match(result.stdout, /\[1\/2\/3\]/)
      assert.doesNotMatch(result.stdout, /\[[45]\]/)
      assert.equal(/\[1\/2\]/.test(result.stdout), Boolean(codec))
      const info = readInfo(join(batchDirectory, '横屏样片' + suffix + '.mp4'))
      assert.deepEqual(attached(info).map(picture => picture.codec_name), codec ? [codec] : [])
      assert.equal(videoTrack(info).codec_tag_string, 'avc1')
    }
  })
})

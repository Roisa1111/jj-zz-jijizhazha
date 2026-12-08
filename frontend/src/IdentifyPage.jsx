import React, { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowUpRight, Bird, Camera, ChevronRight, Clipboard, Download, Feather, Image as ImageIcon, Link, Sparkles, Upload, X } from 'lucide-react'
import './identify.css'

const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
}
const IMAGE_TYPES = Object.keys(IMAGE_EXTENSIONS)

function namedImage(blob, name) {
  return new File([blob], `${name}.${IMAGE_EXTENSIONS[blob.type] || 'image'}`, { type: blob.type })
}

async function readClipboardImage() {
  let items
  try {
    items = await navigator.clipboard.read()
  } catch {
    throw new Error('无法读取剪贴板，请复制图片后按 Ctrl+V 或 ⌘V。')
  }
  for (const item of items) {
    const type = item.types.find(type => IMAGE_TYPES.includes(type))
    if (type) return namedImage(await item.getType(type), '剪贴板图片')
  }
  throw new Error('剪贴板中没有支持的图片，请先复制 JPG、PNG、GIF 或 WebP 图片。')
}

export default function IdentifyPage({ active, api, onSelect }) {
  const [photo, setPhoto] = useState(null)
  const [photoError, setPhotoError] = useState('')
  const [loadingPhoto, setLoadingPhoto] = useState(false)
  const [analysis, setAnalysis] = useState(null)
  const [featureImage, setFeatureImage] = useState(null)
  const [url, setUrl] = useState('')
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef(null)
  const photoRequest = useRef(null)
  const analysisRequest = useRef(null)

  useEffect(() => {
    if (photo) return () => URL.revokeObjectURL(photo.preview)
  }, [photo])

  const featureUrl = featureImage?.url
  useEffect(() => {
    if (featureUrl) return () => URL.revokeObjectURL(featureUrl)
  }, [featureUrl])

  useEffect(() => () => {
    photoRequest.current?.abort()
    analysisRequest.current?.abort()
  }, [])

  async function identify(file) {
    analysisRequest.current?.abort()
    const controller = new AbortController()
    analysisRequest.current = controller
    setAnalysis({ pending: true })
    setFeatureImage(null)
    const form = new FormData()
    form.append('image', file)
    let result
    try {
      const response = await fetch(`${api}/identify`, { method: 'POST', body: form, signal: controller.signal })
      const data = await response.json().catch(() => null)
      result = response.ok && data ? { data } : { error: data?.error || '识别失败，请稍后重试。' }
    } catch {
      result = { error: '无法连接识鸟服务，请稍后重试。' }
    }
    if (controller.signal.aborted) return
    setAnalysis(result)
    if (result.data?.feature_image_id) generateFeatureImage(result.data.feature_image_id, controller.signal)
  }

  async function generateFeatureImage(id, signal) {
    setFeatureImage({ pending: true })
    let imageUrl
    try {
      const response = await fetch(`${api}/identify/${id}/feature-image`, { method: 'POST', signal })
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        throw new Error(data?.error || '特征图暂未生成，请稍后重试。')
      }
      const blob = await response.blob()
      const extension = IMAGE_EXTENSIONS[blob.type]
      if (!extension || !blob.size) throw new Error('生图服务没有返回可用的图片。')
      if (signal.aborted) return
      imageUrl = URL.createObjectURL(blob)
      const image = new Image()
      image.src = imageUrl
      await image.decode().catch(() => { throw new Error('生成的特征图无法打开，请重试。') })
      if (!signal.aborted) {
        setFeatureImage({ url: imageUrl, extension })
        imageUrl = undefined
      }
    } catch (error) {
      if (!signal.aborted) setFeatureImage({ error: error instanceof TypeError ? '无法连接生图服务，请稍后重试。' : error.message })
    } finally {
      if (imageUrl) URL.revokeObjectURL(imageUrl)
    }
  }

  async function loadPhoto(source, getFile) {
    photoRequest.current?.abort()
    const controller = new AbortController()
    photoRequest.current = controller
    setPhotoError('')
    setLoadingPhoto(true)
    let preview
    try {
      const file = await getFile(controller.signal)
      if (controller.signal.aborted) return
      if (!file.size || !IMAGE_TYPES.includes(file.type)) {
        throw new Error('请选择 JPG、PNG、GIF 或 WebP 图片。')
      }
      if (file.size > MAX_IMAGE_BYTES) throw new Error('图片大小不能超过 10MB。')

      preview = URL.createObjectURL(file)
      const image = new Image()
      image.src = preview
      await image.decode().catch(() => { throw new Error('无法打开这张图片，请换一张试试。') })
      if (controller.signal.aborted) return

      setPhoto({ file, source, preview })
      preview = undefined
      identify(file)
    } catch (error) {
      if (!controller.signal.aborted) setPhotoError(error.message)
    } finally {
      if (preview) URL.revokeObjectURL(preview)
      if (!controller.signal.aborted) setLoadingPhoto(false)
    }
  }

  const pasteImage = useEffectEvent(event => {
    const file = Array.from(event.clipboardData?.files || []).find(file => file.type.startsWith('image/'))
    if (!file) return
    event.preventDefault()
    loadPhoto('剪贴板粘贴', () => file)
  })

  useEffect(() => {
    if (!active) return
    const onPaste = event => pasteImage(event)
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [active])

  function removePhoto() {
    photoRequest.current?.abort()
    analysisRequest.current?.abort()
    setLoadingPhoto(false)
    setPhotoError('')
    setPhoto(null)
    setAnalysis(null)
    setFeatureImage(null)
  }

  function dropPhoto(event) {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files[0]
    if (file) loadPhoto('拖拽上传', () => file)
  }

  function loadUrl(event) {
    event.preventDefault()
    loadPhoto('图片 URL', async signal => {
      let address
      try {
        address = new URL(url.trim())
      } catch {
        throw new Error('请输入以 http:// 或 https:// 开头的图片链接。')
      }
      if (!['http:', 'https:'].includes(address.protocol)) {
        throw new Error('请输入以 http:// 或 https:// 开头的图片链接。')
      }
      let response
      try {
        response = await fetch(`${api}/image-from-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: address.href }),
          signal,
        })
      } catch {
        throw new Error('无法连接图片加载服务，请稍后重试。')
      }
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        throw new Error(data?.error || '无法加载该图片，请检查链接或使用本地上传。')
      }
      return namedImage(await response.blob(), '链接图片')
    })
  }

  if (!active) return null

  const result = analysis?.data
  const notBird = result?.status === 'not_bird'
  const currentStep = featureImage ? 2 : analysis ? 1 : 0
  const resultStatus = analysis?.pending ? '分析中' : analysis?.error ? '识别失败' : result?.bird && result.status === 'identified' ? '分析完成' : result ? '暂未确认' : '等待照片'

  return <main className="page identify-page">
    <header className="page-heading identify-heading">
      <div>
        <h1><span>AI</span> 识鸟</h1>
        <p>上传鸟类照片，查看候选鸟种与可见特征。</p>
      </div>
      <ol className="identify-steps" aria-label="识鸟流程">
        {[[Camera, '导入照片'], [Bird, '鸟种分析'], [ImageIcon, '特征判断图']].map(([Icon, label], index) => <li key={label} aria-current={currentStep === index ? 'step' : undefined}>
          {index > 0 && <ChevronRight className="step-divider" size={14} aria-hidden="true" />}
          <span><Icon size={15} aria-hidden="true" />{label}</span>
        </li>)}
      </ol>
    </header>

    <div className="identify-workspace">
      <section className="photo-panel" aria-labelledby="photo-panel-title">
        <header className="identify-panel-heading">
          <h2 id="photo-panel-title"><Camera size={18} aria-hidden="true" />照片输入</h2>
          <span className="photo-hint">单张 ≤ 10 MB</span>
        </header>
        <input ref={fileInput} type="file" accept={IMAGE_TYPES.join(',')} hidden onChange={event => {
          const file = event.target.files[0]
          event.target.value = ''
          if (file) loadPhoto('本地上传', () => file)
        }} />
        <div
          className={`photo-dropzone${dragging ? ' is-dragging' : ''}`}
          onDragOver={event => {
            event.preventDefault()
            if (event.dataTransfer.types.includes('Files')) {
              event.dataTransfer.dropEffect = 'copy'
              setDragging(true)
            }
          }}
          onDragLeave={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
          }}
          onDrop={dropPhoto}
        >
          {photo ? <div className="photo-preview">
            <img src={photo.preview} alt="待识别的鸟类照片预览" />
            <button className="remove-photo" type="button" onClick={removePhoto} aria-label="移除照片"><X size={17} /></button>
          </div> : <div className="photo-drop-content">
            <span className="photo-camera"><Camera size={26} aria-hidden="true" /></span>
            <h3>将照片拖到这里</h3>
            <button className="photo-primary" type="button" onClick={() => fileInput.current.click()}><Upload size={16} aria-hidden="true" />本地上传</button>
          </div>}
        </div>

        {photo && <div className="photo-meta">
          <div><strong>{photo.file.name}</strong><small>{photo.source} · 预览就绪</small></div>
          <button type="button" className="photo-secondary" onClick={() => fileInput.current.click()}><Upload size={16} />更换本地照片</button>
        </div>}
        <p className="photo-formats" aria-label="支持的图片格式">JPG / PNG / GIF / WebP</p>

        <div className="photo-options">
          <div className="photo-clipboard">
            <span className="photo-control-label">剪贴板</span>
            <button type="button" className="photo-secondary" onClick={() => loadPhoto('剪贴板粘贴', readClipboardImage)}>
              <Clipboard size={16} aria-hidden="true" />粘贴图片<kbd aria-hidden="true">Ctrl+V / ⌘V</kbd>
            </button>
          </div>
          <form className="photo-url" onSubmit={loadUrl}>
            <label className="photo-control-label" htmlFor="bird-photo-url">图片 URL</label>
            <div>
              <div className="photo-url-input"><Link size={15} aria-hidden="true" /><input id="bird-photo-url" type="text" inputMode="url" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://…" maxLength={2048} /></div>
              <button className="photo-secondary" type="submit" disabled={!url.trim()}>加载图片</button>
            </div>
          </form>
        </div>
        {loadingPhoto && <p className="photo-feedback" role="status">正在准备图片…</p>}
        {photoError && <p className="photo-feedback" role="alert">{photoError}</p>}
      </section>

      <section className="photo-results" aria-labelledby="photo-results-title">
        {!notBird && <header className="identify-panel-heading">
          <h2 id="photo-results-title"><Bird size={19} aria-hidden="true" />识别结果</h2>
          <span className={`identify-status${analysis?.pending ? ' is-working' : ''}${analysis?.error ? ' is-error' : ''}`}>{resultStatus}</span>
        </header>}
        {notBird ? <div className="identify-empty" role="status"><h2 id="photo-results-title">不是鸟类</h2></div>
          : result ? <IdentificationResult result={result} onSelect={onSelect} /> : <div className="identify-empty">
          <div className={`identify-observation-icon${analysis?.pending ? ' is-working' : ''}`} aria-hidden="true"><Feather size={31} /></div>
          <div role="status">
            <h3>{analysis?.pending ? '正在识别照片' : analysis?.error ? '识别暂未完成' : '等待导入照片'}</h3>
            <p>{analysis?.pending ? '正在比对羽色、鸟喙与体型。' : analysis?.error || '导入后自动分析鸟种与外观特征。'}</p>
          </div>
          {analysis?.error && <button className="photo-secondary" type="button" onClick={() => identify(photo.file)}>重新识别</button>}
        </div>}
      </section>
    </div>
    {featureImage && result?.bird && <FeatureImage image={featureImage} result={result}
      onRetry={() => generateFeatureImage(result.feature_image_id, analysisRequest.current.signal)} />}
  </main>
}

function FeatureImage({ image, result, onRetry }) {
  const name = result.bird.name
  return <section className="feature-image-panel" aria-labelledby="feature-image-title" aria-busy={Boolean(image.pending)}>
    <header className="identify-panel-heading">
      <h2 id="feature-image-title"><ImageIcon size={18} aria-hidden="true" />特征判断图</h2>
      {image.url && <a className="photo-secondary" href={image.url} download={`${name}-特征判断图.${image.extension}`}>
        <Download size={16} />下载图片
      </a>}
    </header>
    {image.url ? <figure>
      <img src={image.url} alt={`${name}的特征判断图`} />
      {result.features?.length > 0 && <figcaption>本次识别特征 · {result.features.join('、')}</figcaption>}
    </figure> : <div className="feature-image-status">
      {image.pending ? <p role="status"><Sparkles size={18} />正在根据原图生成特征判断图…</p> : <>
        <p role="alert">{image.error}</p>
        <button className="photo-secondary" type="button" onClick={onRetry}>重新生成</button>
      </>}
    </div>}
  </section>
}

function IdentificationResult({ result, onSelect }) {
  const bird = result.status === 'identified' ? result.bird : null
  const confidence = Math.round((bird?.confidence || 0) * 100)
  return <div className="identification-result">
    <div className="identify-match">
      <span className="identify-result-label">主要判断</span>
      <h3>{bird?.name || '暂未确认'}</h3>
      {bird && <>
        <i>{bird.english_name || bird.latin}</i>
        <div className="identify-confidence">
          <span>置信度</span><strong>{confidence}%</strong>
          <meter min="0" max="100" value={confidence} aria-label="置信度" />
        </div>
      </>}
      <p>{result.reason}</p>
    </div>
    {result.candidates?.length > 0 && <div className="identify-candidates">
      <h3 className="identify-result-label">候选鸟种</h3>
      <ol>{result.candidates.map((candidate, index) => <li key={candidate.id}>
        <span className="identify-rank">{String(index + 1).padStart(2, '0')}</span>
        <div>
          <strong>{candidate.name}</strong>
          <small>{candidate.english_name || candidate.id}</small>
          <p>{candidate.reason || candidate.data?.short}</p>
        </div>
        <strong className="identify-candidate-confidence">{Math.round(candidate.confidence * 100)}%</strong>
        {candidate.data && <button type="button" className="identify-candidate-details" aria-label={`查看${candidate.name}图鉴`} onClick={() => onSelect(candidate.id)}><ArrowUpRight size={16} aria-hidden="true" /></button>}
      </li>)}</ol>
    </div>}
    {bird?.data && <div className="identify-facts"><h3 className="identify-result-label">科普资料</h3><p>{bird.data.short}</p><small>{bird.data.habitat} · {bird.data.season}</small></div>}
  </div>
}

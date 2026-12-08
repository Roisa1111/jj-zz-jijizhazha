from flask import Flask, Response, jsonify, request, send_from_directory
from flask_cors import CORS
from dotenv import load_dotenv
from werkzeug.exceptions import RequestEntityTooLarge
from pathlib import Path
from tempfile import NamedTemporaryFile
import base64
import json
import logging
import os
import uuid
import requests

if __package__:
    from .feature_images import FeatureImageError, generate_feature_image
    from .image_urls import ImageUrlError, MAX_IMAGE_BYTES, fetch_public_image, image_mimetype
else:
    from feature_images import FeatureImageError, generate_feature_image
    from image_urls import ImageUrlError, MAX_IMAGE_BYTES, fetch_public_image, image_mimetype

BASE = Path(__file__).resolve().parent
load_dotenv(BASE / '.env')
DATA = BASE / 'data' / 'birds.json'
UPLOADS = BASE / 'uploads'
FEATURE_IMAGES = UPLOADS / '.features'
app = Flask(__name__)
# Allow room for multipart headers while enforcing the image limit separately.
app.config['MAX_CONTENT_LENGTH'] = MAX_IMAGE_BYTES + 64 * 1024
cors_origins = os.getenv('CORS_ORIGINS', '*')
if cors_origins != '*':
    cors_origins = [origin.strip() for origin in cors_origins.split(',') if origin.strip()]
    frontend_origin = 'https://jiji-zhazha-web.onrender.com'
    if frontend_origin not in cors_origins:
        cors_origins.append(frontend_origin)
CORS(app, resources={r'/api/*': {'origins': cors_origins}, r'/uploads/*': {'origins': cors_origins}})
FEATURE_IMAGES.mkdir(parents=True, exist_ok=True)
logger = logging.getLogger('jiji-zhazha.xiuai')
IMAGE_SUFFIXES = {'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp'}
XIUAI_RESPONSES_URL = 'https://router-api.xiu.ai/v1/responses'
DEFAULT_XIUAI_MODEL = 'gpt-6.2-astra'

@app.errorhandler(RequestEntityTooLarge)
def request_too_large(_error):
    return jsonify({'error': '图片大小不能超过 10MB'}), 413

def birds():
    return json.loads(DATA.read_text(encoding='utf-8'))

@app.get('/health')
@app.get('/api/health')
def health():
    return jsonify({'status':'ok','service':'叽叽喳喳 API'})

@app.get('/api/birds')
def list_birds():
    return jsonify(birds())

@app.get('/api/birds/<bird_id>')
def get_bird(bird_id):
    item = next((b for b in birds() if b['id'] == bird_id), None)
    return (jsonify(item), 200) if item else (jsonify({'error':'未找到该鸟类'}), 404)

def image_data_url(image):
    encoded = base64.b64encode(image.read()).decode('ascii')
    media_type = image.mimetype or 'image/jpeg'
    return f'data:{media_type};base64,{encoded}'

def response_text(payload):
    if payload.get('status') not in (None, 'completed'):
        raise ValueError('Response did not complete')
    text = payload.get('output_text')
    if isinstance(text, str) and text.strip():
        return text
    parts = [
        part['text']
        for item in payload.get('output', [])
        if item.get('type') == 'message'
        for part in item.get('content', [])
        if part.get('type') == 'output_text'
    ]
    if not parts:
        raise ValueError('Response contained no output text')
    return ''.join(parts)

def bird_reference(data):
    return '\n'.join(
        f"- id: {item['id']} | name: {item['name']} | latin: {item['latin']} | "
        f"tag: {item['tag']} | habitat: {item['habitat']} | profile: {item['short']} {item['description']}"
        for item in data
    )

def parse_model_json(content):
    text = (content or '').strip()
    if text.startswith('```'):
        text = text.split('\n', 1)[1] if '\n' in text else text
        text = text.rsplit('```', 1)[0].strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find('{'), text.rfind('}')
        if start >= 0 and end > start:
            return json.loads(text[start:end + 1])
        raise

def normalize_identification(payload, data):
    payload = payload if isinstance(payload, dict) else {}
    status = str(payload.get('status', 'identified')).strip().lower()
    if status == 'not_bird':
        return {'status': 'not_bird', 'bird': None, 'candidates': [], 'reason': '不是鸟类'}
    by_id = {item['id']: item for item in data}
    raw_bird = payload.get('bird', {})
    raw_bird = raw_bird if isinstance(raw_bird, dict) else {}
    bird_id = raw_bird.get('id')
    matched = by_id.get(bird_id)
    bird_name = str(raw_bird.get('name') or raw_bird.get('chinese_name') or (matched['name'] if matched else '')).strip()
    english_name = str(raw_bird.get('english_name') or raw_bird.get('english') or raw_bird.get('latin') or (matched['latin'] if matched else '')).strip()
    if status == 'unknown' or not bird_name:
        matched = None
        status = 'unknown'

    raw_candidates = payload.get('candidates', [])
    candidates = []
    if isinstance(raw_candidates, list):
        for candidate in raw_candidates[:3]:
            if not isinstance(candidate, dict):
                continue
            candidate_name = str(candidate.get('name') or candidate.get('chinese_name') or '').strip()
            if not candidate_name:
                continue
            candidate_id = str(candidate.get('id') or candidate.get('english_name') or candidate_name).strip()
            item = by_id.get(candidate.get('id'))
            try:
                confidence = max(0, min(1, float(candidate.get('confidence', 0))))
            except (TypeError, ValueError):
                confidence = 0
            candidates.append({
                'id': candidate_id,
                'name': candidate_name,
                'english_name': str(candidate.get('english_name') or candidate.get('english') or candidate.get('latin') or '').strip(),
                'confidence': confidence,
                'reason': str(candidate.get('reason', ''))[:240],
                'data': item,
            })
    if bird_name and not any(candidate['id'] == (matched['id'] if matched else bird_id or english_name or bird_name) for candidate in candidates):
        try:
            confidence = max(0, min(1, float(raw_bird.get('confidence', 0))))
        except (TypeError, ValueError):
            confidence = 0
        candidates.insert(0, {
            'id': matched['id'] if matched else (bird_id or english_name or bird_name),
            'name': matched['name'] if matched else bird_name,
            'english_name': english_name or (matched.get('latin', '') if matched else ''),
            'confidence': confidence,
            'reason': str(raw_bird.get('reason', ''))[:240],
            'data': matched,
        })
    result_id = matched['id'] if matched else (bird_id or english_name or bird_name)
    return {
        'status': status,
        'bird': {
            'id': result_id,
            'name': matched['name'] if matched else bird_name,
            'english_name': english_name or (matched.get('latin', '') if matched else ''),
            'confidence': next((c['confidence'] for c in candidates if c['id'] == result_id), 0),
            'data': matched,
        } if bird_name else None,
        'reason': str(payload.get('reason', '图片中的鸟类特征不足以完成可靠识别'))[:500],
        'candidates': candidates[:3],
    }

@app.post('/api/image-from-url')
def image_from_url():
    payload = request.get_json(silent=True)
    url = payload.get('url') if isinstance(payload, dict) else None
    try:
        image, mimetype = fetch_public_image(url)
    except ImageUrlError as error:
        return jsonify({'error': str(error)}), error.status
    return Response(image, mimetype=mimetype, headers={
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    })


@app.post('/api/identify')
def identify():
    image = request.files.get('image')
    if not image:
        return jsonify({'error':'请上传图片'}), 400
    if image.mimetype not in IMAGE_SUFFIXES:
        return jsonify({'error':'请上传 JPG、PNG、GIF 或 WebP 图片'}), 400
    image.seek(0, os.SEEK_END)
    size = image.tell()
    image.seek(0)
    if size > MAX_IMAGE_BYTES:
        raise RequestEntityTooLarge()
    api_key = os.getenv('XIUAI_API_KEY', '').strip()
    if not api_key:
        return jsonify({'error':'服务器尚未配置 XiuAI API 密钥'}), 503
    upload_id = uuid.uuid4()
    saved = UPLOADS / f'{upload_id.hex}{IMAGE_SUFFIXES[image.mimetype]}'
    image.save(saved)
    data = birds()
    image.seek(0)
    prompt = f'''你是江西鸟类野外识别助手。请只根据图片中可见的真实特征进行判断，不要猜测图片之外的信息。
以下是本地鸟类资料，可用于补充已知物种的栖息地和科普信息，但不要把识别结果限制在这份资料内：
{bird_reference(data)}

请返回严格 JSON，不要 Markdown，不要额外文字：
{{"status":"identified、unknown 或 not_bird","bird":{{"id":"稳定的英文名或物种标识","name":"鸟类中文名称","english_name":"鸟类英文名称","confidence":0.0,"reason":"基于羽色、体型、嘴、姿态、栖息环境等可见特征的识别依据"}},"reason":"整体判断说明","features":["原图中清楚可见的中文特征短语"],"candidates":[{{"id":"英文名或物种标识","name":"中文名称","english_name":"英文名称","confidence":0.0,"reason":"该候选与图片特征的匹配依据"}}]}}
要求：可以返回本地资料以外的鸟类；candidates 最多 3 个并按置信度降序；confidence 必须是 0 到 1 的数字；features 最多 4 条，仅写照片中清楚可见、可用引线标注的外观特征，每条不超过 18 字。不推测被遮挡的部位、性别或年龄。确定图片里没有鸟时，status 返回 not_bird，bird 返回 null，features 和 candidates 返回空数组，reason 只写“不是鸟类”。无法确定画面里是否有鸟，或有鸟但无法可靠判断鸟种时，status 返回 unknown，bird 返回 null，features 返回空数组，candidates 可以为空，不要编造鸟名。'''
    payload = {
        'model': os.getenv('XIUAI_MODEL', '').strip() or DEFAULT_XIUAI_MODEL,
        'input': [{
            'role': 'user',
            'content': [
                {'type': 'input_text', 'text': prompt},
                {'type': 'input_image', 'image_url': image_data_url(image), 'detail': 'auto'},
            ],
        }],
        'store': False,
        'max_output_tokens': 1600,
    }
    try:
        with requests.Session() as session:
            session.trust_env = False
            response = session.post(
                XIUAI_RESPONSES_URL,
                headers={'Authorization': f'Bearer {api_key}'},
                json=payload,
                timeout=(10, 60),
                allow_redirects=False,
            )
    except requests.Timeout:
        logger.warning('XiuAI request timed out')
        return jsonify({'error':'XiuAI 识别请求超时，请稍后重试'}), 504
    except requests.RequestException as error:
        logger.warning('XiuAI request failed error_type=%s', type(error).__name__)
        return jsonify({'error':'XiuAI 识别服务暂时不可用，请稍后重试'}), 502
    if response.status_code != 200:
        logger.warning('XiuAI API error status=%s request_id=%s', response.status_code,
                       response.headers.get('x-oneapi-request-id'))
        if response.status_code == 401:
            return jsonify({'error':'XiuAI API 密钥无效，请检查后端配置'}), 502
        if response.status_code in (402, 403):
            return jsonify({'error':'XiuAI 拒绝了此次请求，请检查模型权限和账户额度'}), 502
        if response.status_code == 429:
            return jsonify({'error':'XiuAI 请求频率受限，请稍后重试'}), 429
        return jsonify({'error':'XiuAI 识别请求失败，请稍后重试'}), 502
    try:
        completion = parse_model_json(response_text(response.json()))
        result = normalize_identification(completion, data)
    except (AttributeError, KeyError, TypeError, ValueError):
        logger.warning('XiuAI response parse failed request_id=%s', response.headers.get('x-oneapi-request-id'))
        return jsonify({'error':'XiuAI 未返回可用的识别结果，请稍后重试'}), 502
    result['image_url'] = f'/uploads/{saved.name}'
    bird = result['bird']
    if result['status'] == 'identified' and bird:
        raw_features = completion.get('features')
        features = []
        if isinstance(raw_features, list):
            features = list(dict.fromkeys(
                text.strip()[:18] for text in raw_features if isinstance(text, str) and text.strip()
            ))[:4]
        judgment = {
            'mimetype': image.mimetype,
            'name': bird['name'][:60],
            'subtitle': ((bird['data'] or {}).get('latin') or bird['english_name'])[:100],
            'features': features,
            'reason': result['reason'],
        }
        try:
            (FEATURE_IMAGES / f'{upload_id.hex}.json').write_text(json.dumps(judgment, ensure_ascii=False), encoding='utf-8')
            result['feature_image_id'] = str(upload_id)
            result['features'] = features
        except OSError:
            logger.exception('Unable to save feature image parameters')
    return jsonify(result)


@app.post('/api/identify/<uuid:upload_id>/feature-image')
def identify_feature_image(upload_id):
    metadata = FEATURE_IMAGES / f'{upload_id.hex}.json'
    cached = FEATURE_IMAGES / f'{upload_id.hex}.image'
    try:
        if cached.is_file():
            content = cached.read_bytes()
        else:
            judgment = json.loads(metadata.read_text(encoding='utf-8'))
            source = UPLOADS / f"{upload_id.hex}{IMAGE_SUFFIXES[judgment['mimetype']]}"
            api_key = os.getenv('XIUAI_API_KEY', '').strip()
            if not api_key:
                return jsonify({'error': '服务器尚未配置 XiuAI API 密钥'}), 503
            content = generate_feature_image(source, judgment, api_key)
            with NamedTemporaryFile(dir=FEATURE_IMAGES, delete=False) as temporary:
                temp_path = Path(temporary.name)
                try:
                    temporary.write(content)
                    temporary.close()
                    temp_path.replace(cached)
                finally:
                    temporary.close()
                    temp_path.unlink(missing_ok=True)
        return Response(content, mimetype=image_mimetype(content[:16]), headers={
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        })
    except FileNotFoundError:
        return jsonify({'error': '这次识别没有可用的特征图，请重新识别照片。'}), 404
    except FeatureImageError as error:
        return jsonify({'error': str(error)}), error.status
    except (OSError, KeyError, ValueError):
        logger.exception('Unable to load or save feature image')
        return jsonify({'error': '无法保存或读取特征图，请稍后重试。'}), 500


@app.get('/uploads/<name>')
def uploads(name):
    return send_from_directory(UPLOADS, name)

if __name__ == '__main__':
    port = int(os.getenv('PORT', '5000'))
    debug = os.getenv('FLASK_DEBUG', '0').lower() in {'1', 'true', 'yes'}
    app.run(host='0.0.0.0', port=port, debug=debug)

"""Read this service's fields without importing unrelated project credentials."""
import os
import re
import json
from pathlib import Path
from dataclasses import dataclass, field
from urllib.parse import urlsplit

MODEL_FIELDS = {"VOLCENGINE_API_KEY", "ARK_API_KEY", "DEMO_TEXT_MODEL", "IMAGE_MODEL", "ARK_BASE_URL", "MODEL_CONTEXT_PROFILES_FILE", "MODEL_PROFILES_FILE", "MODEL_MANAGER_URL"}
ALLOWED = MODEL_FIELDS | {
    "BUSINESS_API_URL", "INTERNAL_TOKEN", "AGENT_CHECKPOINT_PATH",
    "LOG_LEVEL", "LOG_DIR", "LOG_MAX_BYTES", "LOG_BACKUP_COUNT",
}


def read_fields(path: Path, allowed: set[str]) -> dict:
    values = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        match = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$", line)
        if not match or match[1] not in allowed:
            continue
        raw = match[2].strip()
        quoted = re.fullmatch(r'''(['"])(.*?)\1\s*(?:#.*)?''', raw)
        values[match[1]] = quoted[2] if quoted else raw.split('#', 1)[0].strip()
    return values


@dataclass
class Settings:
    business_url: str
    internal_token: str = field(repr=False)
    model_key: str = field(repr=False)
    text_model: str
    image_model: str
    ark_base_url: str
    checkpoint_path: str
    log_level: str = "info"
    log_dir: str = "logs"
    log_max_bytes: int = 10485760
    log_backup_count: int = 5
    log_secrets: tuple[str, ...] = field(default=(), repr=False)
    model_context_profiles_path: str = ''
    model_profiles_path: str = ''
    model_credentials: dict[str, str] = field(default_factory=dict, repr=False)
    model_manager_url: str = ''


def _http_url(value: str, name: str) -> str:
    try:
        if value != value.strip() or any(char.isspace() for char in value):
            raise ValueError
        parsed = urlsplit(value)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or
                parsed.username or parsed.password or parsed.query or parsed.fragment or
                not 1 <= (parsed.port or (443 if parsed.scheme == "https" else 80)) <= 65535):
            raise ValueError
    except ValueError:
        raise ValueError(f"{name} must be an HTTP(S) URL without credentials, query or fragment") from None
    return value.rstrip("/")


def _service_path(value: str, name: str, root: Path) -> str:
    if not value or "\x00" in value:
        raise ValueError(f"{name} must be a valid path")
    path = Path(value)
    return str((path if path.is_absolute() else root / path).resolve())


def load_settings(root: Path | None = None) -> Settings:
    root = root or Path(__file__).resolve().parents[1]
    environment = os.getenv("APP_ENV", "local")
    if environment not in {"local", "test", "prod"}:
        raise ValueError("APP_ENV must be local, test or prod")
    path = Path(os.getenv("PLATFORM_ENV_FILE") or root / ".env")
    if os.getenv("PLATFORM_ENV_FILE") and not path.is_file():
        raise ValueError("The specified environment file does not exist")
    local = read_fields(path, ALLOWED) if path.is_file() else {}
    path = os.getenv("MODELS_ENV_FILE")
    if path:
        if not Path(path).is_file():
            raise ValueError("The specified model environment file does not exist")
        local.update(read_fields(Path(path), MODEL_FIELDS))
    get = lambda name: os.environ[name] if name in os.environ else local.get(name)
    profiles_file = get('MODEL_PROFILES_FILE')
    model_profiles_path = _service_path(profiles_file, 'MODEL_PROFILES_FILE', root) if profiles_file else ''
    credential_fields = set()
    if model_profiles_path:
        try:
            file = Path(model_profiles_path)
            if file.stat().st_size > 1024 * 1024:
                raise ValueError
            manifest = json.loads(file.read_text(encoding='utf-8-sig'))
            for connection in manifest['connections']:
                name = connection['credentialEnv']
                if (not isinstance(name, str) or not re.fullmatch(r'[A-Z][A-Z0-9_]{0,127}', name)
                        or name in ALLOWED - MODEL_FIELDS):
                    raise ValueError
                credential_fields.add(name)
        except (OSError, ValueError, TypeError, KeyError):
            raise ValueError('Model profiles file is missing or invalid; check the server-side configuration') from None
        base_file = Path(os.getenv('PLATFORM_ENV_FILE') or root / '.env')
        if base_file.is_file():
            local.update(read_fields(base_file, credential_fields))
        if model_file := os.getenv('MODELS_ENV_FILE'):
            local.update(read_fields(Path(model_file), credential_fields))
    text = get("DEMO_TEXT_MODEL") or "doubao-seed-2-0-pro-260215"
    token = get("INTERNAL_TOKEN") or ""
    if environment != "local" and not token:
        raise ValueError("INTERNAL_TOKEN is required in server environments")
    log_level = (get("LOG_LEVEL") or "info").lower()
    if log_level not in {"debug", "info", "warn", "warning", "error"}:
        raise ValueError("LOG_LEVEL must be debug, info, warn or error")
    if log_level == "warning":
        log_level = "warn"
    try:
        log_max_bytes = int(get("LOG_MAX_BYTES") or "10485760")
        log_backup_count = int(get("LOG_BACKUP_COUNT") or "5")
        if not 1 <= log_max_bytes <= 1073741824 or not 1 <= log_backup_count <= 100:
            raise ValueError
    except ValueError:
        raise ValueError("LOG_MAX_BYTES and LOG_BACKUP_COUNT must be valid positive sizes/counts") from None
    log_dir = _service_path(get("LOG_DIR") or "logs", "LOG_DIR", root)
    profiles_path = get("MODEL_CONTEXT_PROFILES_FILE")
    return Settings(
        business_url=_http_url(get("BUSINESS_API_URL") or "http://127.0.0.1:8000", "BUSINESS_API_URL"),
        internal_token=token or "media-workflow-local",
        model_key=get("VOLCENGINE_API_KEY") or get("ARK_API_KEY") or "",
        text_model=text,
        image_model=get("IMAGE_MODEL") or "doubao-seedream-5-5-261028",
        ark_base_url=_http_url(get("ARK_BASE_URL") or "https://ark.cn-beijing.volces.com/api/v3", "ARK_BASE_URL"),
        checkpoint_path=_service_path(get("AGENT_CHECKPOINT_PATH") or "data/checkpoints.sqlite", "AGENT_CHECKPOINT_PATH", root),
        log_level=log_level,
        log_dir=log_dir,
        log_max_bytes=log_max_bytes,
        log_backup_count=log_backup_count,
        log_secrets=tuple(value for value in (token, get("VOLCENGINE_API_KEY"), get("ARK_API_KEY"), *(get(name) for name in credential_fields)) if value),
        model_context_profiles_path=_service_path(profiles_path, "MODEL_CONTEXT_PROFILES_FILE", root) if profiles_path else "",
        model_profiles_path=model_profiles_path,
        model_credentials={name: get(name) or '' for name in credential_fields},
        model_manager_url=_http_url(get('MODEL_MANAGER_URL'), 'MODEL_MANAGER_URL') if get('MODEL_MANAGER_URL') else '',
    )

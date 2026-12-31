"""Run after changing holmes.webp or prompts/routed.md to keep the standalone binary self-contained."""
from base64 import b64encode
from pathlib import Path

assets = Path(__file__).resolve().parent
encoded = b64encode((assets / "holmes.webp").read_bytes()).decode("ascii")
(assets.parent / "src" / "hero.blood").write_text(
    'namespace holmes\n\n// Generated from assets/holmes.webp by python3 assets/embed.py\n'
    f'priv const HERO: str = "data:image/webp;base64,{encoded}"\n'
)

prompt = (assets.parent / "prompts" / "routed.md").read_text()
(assets.parent / "src" / "routine.blood").write_text(
    'namespace holmes\n\n// Generated from prompts/routed.md by python3 assets/embed.py\n'
    f'priv const ROUTINE: str = r##"{prompt}"##\n'
)

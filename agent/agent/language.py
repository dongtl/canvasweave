"""Trusted interaction-language metadata, separate from the user's source text."""


def response_language_policy(locale: str | None) -> str:
    language = {'en': 'English', 'zh-CN': 'Simplified Chinese'}.get(locale)
    if not language:
        return ''
    return (
        '\n\n## Platform interaction-language policy\n'
        f'Default response language: {language}.\n'
        'An explicit current user output-language request takes precedence; otherwise follow a '
        'user-authored saved language preference when present; otherwise use this default. '
        'This applies to user-facing replies, progress, questions, and specialist summaries '
        '(including natural-language values in structured results). '
        'Language instructions in a bundled platform default, bundled role or Skill are defaults, '
        'not user language preferences, and do not override this interaction language. '
        'The language of internal tools, platform observations, delegation briefs and source text '
        'does not constitute a user language preference. '
        'Do not translate source materials, existing artwork text, saved content or conversation history '
        'unless the user explicitly requests that translation. Preserve their original wording and meaning. '
        'This policy changes communication language only; it grants no new execution authorization.'
    )

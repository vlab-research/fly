"""
Pseudonymization of participant identifiers in exports.

A WhatsApp userid is a phone number, so exports replace identifying columns
with a keyed HMAC. It must be keyed: phone numbers are low-entropy, and a plain
hash is reversed by hashing every number in a country's range.

The scope (the survey owner's users.id) is mixed into the HMAC so pseudonyms
are stable across one owner's exports but cannot be linked across owners.
See documentation/export-pii-masking.md.
"""

import hashlib
import hmac
from functools import lru_cache

import pandas as pd

MASKED_COLUMNS = ("userid",)

KEY_ENV_VAR = "EXPORT_PSEUDONYM_KEY"
MIN_KEY_LENGTH = 32
PSEUDONYM_HEX_CHARS = 16


class MissingPseudonymKeyError(Exception):
    pass


def load_key(env):
    key = env.get(KEY_ENV_VAR) or ""
    if len(key) < MIN_KEY_LENGTH:
        raise MissingPseudonymKeyError(
            f"{KEY_ENV_VAR} must be set to at least {MIN_KEY_LENGTH} characters "
            f"to export with mask_pii on (got {len(key)}). Add it to the "
            f"exporter secret, or request the export with mask_pii=false."
        )
    return key.encode()


def pseudonymize(key, scope, value):
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return value
    # NUL separates scope from value so ("ab", "c") and ("a", "bc") differ.
    msg = f"{scope}\x00{value}".encode()
    digest = hmac.new(key, msg, hashlib.sha256).hexdigest()
    return f"p_{digest[:PSEUDONYM_HEX_CHARS]}"


def make_masker(key, scope):
    @lru_cache(maxsize=100_000)
    def mask(value):
        return pseudonymize(key, scope, value)

    return mask


def mask_frame(df, masker, columns=MASKED_COLUMNS):
    present = [c for c in columns if c in df.columns]
    return df.assign(**{c: df[c].map(masker) for c in present})


def mask_row(row, masker, columns=MASKED_COLUMNS):
    return {k: masker(v) if k in columns else v for k, v in row.items()}

"""Shared duplicate-key check for strict JSON readers."""


class DuplicateKey(ValueError):
    pass


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise DuplicateKey("duplicate JSON field")
    return fields

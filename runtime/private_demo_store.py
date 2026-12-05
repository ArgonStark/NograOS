"""Open dedicated, operator-owned SQLite journals for private demos."""
from contextlib import closing, contextmanager
import os
import sqlite3
import stat


def open_database(path, mode):
    return sqlite3.connect(path.absolute().as_uri() + f"?mode={mode}", uri=True, timeout=2)


def check_database(db, application_id, label):
    if db.execute("PRAGMA application_id").fetchone()[0] != application_id:
        raise ValueError(f"a dedicated {label} demo database is required")


def initialize(path, application_id, label, schema):
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid():
            raise ValueError("database must be a private, operator-owned regular file") from None
        with closing(open_database(path, "ro")) as db:
            check_database(db, application_id, label)
    else:
        os.close(fd)
        with closing(open_database(path, "rw")) as db:
            db.executescript(f"BEGIN IMMEDIATE; PRAGMA application_id={application_id}; {schema} COMMIT;")


@contextmanager
def demo_database(path, mode, application_id, label):
    with closing(open_database(path, mode)) as db, db:
        check_database(db, application_id, label)
        yield db

# Syntax-check Supabase migration files with Postgres's own parser (libpg_query via
# pglast), including PL/pgSQL function bodies. Catches syntax errors only — not
# missing columns or type mismatches, which need a real database.
#   python tmp/check-sql.py supabase/phase_a_1_functions.sql [...]
import sys
from pglast import parse_sql, parse_plpgsql
from pglast.parser import split

ok = True
for path in sys.argv[1:]:
    sql = open(path, encoding='utf-8').read()
    try:
        stmts = parse_sql(sql)
    except Exception as e:
        print(f'{path}: SQL parse error: {e}')
        ok = False
        continue
    fns = 0
    for stmt_sql in split(sql):
        head = stmt_sql.lstrip().lower()
        if head.startswith('create or replace function') and 'language plpgsql' in head:
            fns += 1
            try:
                parse_plpgsql(stmt_sql)
            except Exception as e:
                name = stmt_sql.split('(')[0].split()[-1]
                print(f'{path}: PL/pgSQL error in {name}: {e}')
                ok = False
    print(f'{path}: {len(stmts)} statements, {fns} plpgsql functions parsed')
sys.exit(0 if ok else 1)

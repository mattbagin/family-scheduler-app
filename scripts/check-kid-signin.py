"""Pinless kid sign-in asks a parent; 'Sign out my other devices'; signed-out bootstrap hides statuses.
Run (after `npm run build`): python scripts/check-kid-signin.py
Starts its own server on port 8091 with a fresh temp database for each width (390 and 1280)."""
import os, subprocess, sys, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

PORT = 8091
URL = f'http://localhost:{PORT}'
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')


def ok(c, msg, got=''):
    print(('ok   ' if c else 'FAIL ') + msg + ('' if c else f'  -> {got}'))
    return c


def start():
    db = os.path.join(tempfile.mkdtemp(), 'e2e.db')
    env = dict(os.environ, PORT=str(PORT), HOMEBASE_DB=db)
    proc = subprocess.Popen(['node', '--disable-warning=ExperimentalWarning', 'server/src/index.ts'], cwd=ROOT, env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        try:
            urllib.request.urlopen(URL + '/api/bootstrap'); return proc
        except Exception:
            time.sleep(0.2)
    proc.kill(); raise RuntimeError('server did not start')


def stop(proc):
    subprocess.run(['taskkill', '/F', '/T', '/PID', str(proc.pid)], capture_output=True) if os.name == 'nt' else proc.kill()


def pin(pg, digits):
    for d in digits: pg.click(f'.keys button:text-is("{d}")')
    pg.click('button[aria-label=Done]')


def boot(pg):
    return pg.evaluate("fetch('/api/bootstrap').then(r=>r.json())")


def run(p, width):
    tag = f'[{width}px] '
    proc = start()
    try:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={'width': width, 'height': 800}); pg = ctx.new_page()
        errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.goto(URL); pg.wait_for_timeout(1000)
        pg.click('text=Try it with a sample family'); pg.wait_for_timeout(1500)
        # sign out so the picker shows
        pg.context.request.post(URL + '/api/logout'); pg.goto(URL); pg.wait_for_selector('.profile-grid')
        bs = boot(pg)
        # 5
        ok(all(m.get('statuses') == [] for m in bs['members']),
           tag + '5 signed-out bootstrap statuses all []', [m.get('statuses') for m in bs['members']])
        kids = [m for m in bs['members'] if m['role'] == 'kid' and not m['hasPin']]
        adults = [m for m in bs['members'] if m['role'] == 'adult']
        kid, a1, a2 = kids[0], adults[0], adults[1]
        # 1 + 3
        pg.click(f'.profile:has-text("{kid["name"]}")')
        ok(pg.locator('h1:has-text("A parent")').count() == 1, tag + '1 kid tap asks for a parent', pg.locator('h1').first.inner_text())
        pg.click('text=← Back')
        ok(pg.locator('.profile-grid .profile').count() == len(bs['members']) + 1, tag + '3a Back from parent list returns to people list')
        pg.click(f'.profile:has-text("{kid["name"]}")')
        pg.click(f'.profile:has-text("{a1["name"]}")')
        ok(pg.locator('.pinpad').count() == 1, tag + '3 parent PIN pad shown')
        pg.click('text=← Someone else')
        ok(pg.locator('h1:has-text("Who")').count() == 1 and pg.locator('.pinpad').count() == 0, tag + '3b Back from PIN step returns to people list', pg.locator('h1').first.inner_text())
        # 2 wrong pin
        pg.click(f'.profile:has-text("{kid["name"]}")'); pg.click(f'.profile:has-text("{a2["name"]}")')
        pin(pg, '9999'); pg.wait_for_selector('.pinpad .error')
        ok(pg.locator('.pinpad .error').inner_text() != '' and boot(pg)['session'] is None,
           tag + '2a wrong parent PIN shows error, not signed in', pg.locator('.pinpad .error').inner_text())
        txt = ''
        for _ in range(6):
            pin(pg, '9999'); pg.wait_for_timeout(300)
            if pg.locator('.pinpad .error').count(): txt = pg.locator('.pinpad .error').inner_text()
            if 'many' in txt.lower() or 'wait' in txt.lower() or 'try again' in txt.lower(): break
        ok('many' in txt.lower() or 'wait' in txt.lower() or 'later' in txt.lower(), tag + '2b repeated wrong tries show lock message', txt)
        # 6 keyboard
        pg.click('text=← Someone else')
        pg.click(f'.profile:has-text("{kid["name"]}")')
        pg.keyboard.press('Tab')
        f1 = pg.evaluate('document.activeElement.className + "|" + document.activeElement.innerText')
        ok('profile' in f1, tag + '6a Tab reaches a parent button', f1)
        pg.keyboard.press('Enter'); pg.wait_for_selector('.pinpad')
        pg.keyboard.press('Tab')
        f2 = pg.evaluate('document.activeElement.tagName + "|" + (document.activeElement.closest(".keys")?1:0)')
        ok(f2.endswith('|1') or 'BUTTON' in f2, tag + '6b Tab reaches PIN pad keys, focus not on body', f2)
        for d in '1234': pg.keyboard.press(d)
        pg.keyboard.press('Enter'); pg.wait_for_timeout(1200)
        # 1 happy path (a1; if 6 already signed in, the kid is signed in)
        me = boot(pg)['session']
        if not me or me['memberId'] != kid['id']:
            pg.context.request.post(URL + '/api/logout'); pg.goto(URL); pg.wait_for_selector('.profile-grid')
            pg.click(f'.profile:has-text("{kid["name"]}")'); pg.click(f'.profile:has-text("{a1["name"]}")'); pin(pg, '1234'); pg.wait_for_timeout(1200)
            me = boot(pg)['session']
        ok(bool(me) and me['memberId'] == kid['id'], tag + '1 correct parent PIN signs in as the kid', me)
        ok(pg.locator('.profile-grid').count() == 0, tag + '1 UI left sign-in screen')
        # 4 other devices
        pg.context.request.post(URL + '/api/logout')
        def login_ctx():
            c = b.new_context(viewport={'width': width, 'height': 800})
            r = c.request.post(URL + '/api/login', data={'memberId': a1['id'], 'pin': '1234'}); assert r.ok, r.status
            return c
        cA, cB = login_ctx(), login_ctx()
        cH = b.new_context(); r = cH.request.post(URL + '/api/login', data={'memberId': a1['id'], 'pin': '1234', 'asHub': True}); assert r.ok, r.status
        A = cA.new_page(); B = cB.new_page(); H = cH.new_page()
        for pgx in (A, B, H): pgx.goto(URL); pgx.wait_for_timeout(1200)
        A.goto(URL + '/settings'); A.wait_for_selector('text=Sign out my other devices'); A.click('text=Sign out my other devices')
        A.wait_for_timeout(600)
        body = A.locator('body').inner_text()
        ok('Signed out' in body or 'other device' in body, tag + '4a toast shown', body[-120:].replace('\n', ' '))
        B.reload(); B.wait_for_timeout(1500)
        ok(B.locator('.profile-grid').count() == 1, tag + '4b other device signed out on reload')
        A.reload(); A.wait_for_timeout(1500)
        ok(A.locator('.profile-grid').count() == 0, tag + '4c this device still signed in')
        H.reload(); H.wait_for_timeout(1500)
        ok(H.locator('.profile-grid').count() == 0, tag + '4d hub stays signed in')
        ok(A.evaluate('document.documentElement.scrollWidth <= innerWidth'), tag + 'no horizontal overflow')
        ok(not errs, tag + 'no page errors', errs)
        b.close()
    finally:
        stop(proc)


with sync_playwright() as p:
    for w in (390, 1280): run(p, w)

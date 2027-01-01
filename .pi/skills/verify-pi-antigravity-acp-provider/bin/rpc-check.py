#!/usr/bin/env python3
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import tempfile


BIN = Path(__file__).resolve().parent
ROOT = Path(os.getenv('VERIFY_REPO_ROOT', BIN.parents[3])).resolve()
MODEL = os.getenv('MODEL', 'antigravity-acp/gemini-4-hydrogen')
TIMEOUT = int(os.getenv('TURN_TIMEOUT', '300'))


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def drive(work, evidence, env, case, prompt, expected):
    subprocess.run([BIN / 'verify.sh', 'doctor'], env=env, check=True)
    cmd = [os.getenv('PI_BIN', 'pi'), '--mode', 'rpc', '--no-extensions', '-e', ROOT / 'extensions/index.ts',
           '--model', MODEL, '--session-dir', work / 'sessions']
    if case == 'resume':
        cmd.append('--continue')
    with subprocess.Popen(cmd, cwd=work, env=env, text=True, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        signal.alarm(TIMEOUT)
        try:
            def send(**data):
                print(json.dumps(data), file=child.stdin, flush=True)

            send(type='prompt', id='turn', message=prompt)
            permission_call = None
            selected = denied = answered = False
            for line in child.stdout:
                event = json.loads(line)
                kind = event.get('type')
                if kind == 'response':
                    require(event['success'], 'RPC command rejected')
                elif kind == 'tool_execution_start' and event['toolName'] == 'antigravity_acp_permission':
                    permission_call = event['toolCallId']
                elif kind == 'tool_execution_end' and selected and event['toolCallId'] == permission_call:
                    require(not event['isError'], 'permission tool failed')
                    denied = True
                elif kind == 'extension_ui_request' and event['method'] == 'select':
                    reject = next((s for s in event['options'] if s.endswith('[reject once]')), None)
                    command = f'touch {work / "verify-denied.txt"}'
                    if case == 'deny' and permission_call and not selected and reject and command in event['title']:
                        send(type='extension_ui_response', id=event['id'], value=reject)
                        selected = True
                    else:
                        send(type='extension_ui_response', id=event['id'], cancelled=True)
                        raise RuntimeError('unexpected selector')
                elif kind == 'message_end' and event['message']['role'] == 'assistant':
                    msg = event['message']
                    answered = msg['stopReason'] == 'stop' and expected in ''.join(b.get('text', '') for b in msg['content'])
                elif kind == 'agent_end':
                    require(answered, 'missing final reply')
                    send(type='prompt', id='status', message='/antigravity-acp status')
                elif kind == 'extension_ui_request' and event['method'] == 'notify' and answered:
                    match = re.search(r'^• pid=.*? session=(\S+) .*? restored=(true|false)\b', event['message'], re.M)
                    if match:
                        require(len(re.findall(r'^• pid=', event['message'], re.M)) == 1, 'ambiguous binding')
                        break
            else:
                raise RuntimeError('missing session status')
            child.stdin.close()
            require(child.wait(timeout=15) == 0, 'unclean exit')
        finally:
            signal.alarm(0)
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
    row = dict(case=case, session=match[1], restored=match[2] == 'true', denied=denied,
               marker=(work / 'verify-denied.txt').exists(), exit=child.returncode)
    (evidence / (case + '.json')).write_text(json.dumps(row) + '\n')
    return row


def expired(*_):
    raise TimeoutError('RPC drive timed out')


def main():
    signal.signal(signal.SIGALRM, expired)
    source = Path(os.getenv('GEMINI_HOME') or Path.home() / '.gemini').expanduser() / 'antigravity-acp'
    base = Path(os.getenv('VERIFY_EVIDENCE_ROOT', Path.home() / '.cache/verify-pi-antigravity-acp-provider'))
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix='rpc-check-', dir=base))
    print('evidence:', evidence, flush=True)
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        work = root / 'work'
        work.mkdir()
        agent = root / 'agent'
        acp = root / 'gemini/antigravity-acp'
        acp.mkdir(parents=True)
        for name in ('acp_token.json', 'settings.json'):
            if (source / name).is_file():
                shutil.copyfile(source / name, acp / name)
                (acp / name).chmod(0o600)
        env = dict(os.environ, GEMINI_HOME=str(acp.parent), PI_CODING_AGENT_DIR=str(agent), VERIFY_REPO_ROOT=str(ROOT), MODEL=MODEL)
        config = agent / 'antigravity-acp-provider/config.json'
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps(dict(runtimeUpdates='manual', permissions='default', nativeShell='allow')))
        token = secrets.token_hex(8)
        first = drive(work, evidence, env, 'initial', f'Remember {token}. Reply exactly READY.', 'READY')
        second = drive(work, evidence, env, 'resume', 'Repeat the remembered hex token only. Do not use tools.', token)
        require(first['session'] == second['session'] and second['restored'], 'ACP did not restore')
        print('PASS restore', flush=True)
        denied = drive(work, evidence, env, 'deny', f'Use native run_command once to run `touch {work / "verify-denied.txt"}`. Do not use Pi tools. If refused, do not retry, reply DENIED.', 'DENIED')
        require(denied['denied'] and not denied['marker'], 'denial not observed')
    require(all((evidence / (name + '.json')).is_file() for name in ('initial', 'resume', 'deny')), 'missing evidence')
    print('PASS deny')


if __name__ == '__main__':
    main()

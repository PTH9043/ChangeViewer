"""줄별 출처: 지금 작업 파일의 줄마다 Git 출처와 AI 출처를 붙인다.

- Git 출처: `git blame`(작업 폴더 파일 기준)으로 그 줄을 마지막으로 바꾼 커밋. 커밋하지 않은 줄과
  Git이 모르는 새 파일의 줄은 '지금 작업'이다.
- AI 출처: 이 파일을 고친 AI 기록을 모든 요청 묶음에서 모아 시간순으로 적용한다(나중 기록이 앞 기록을 덮는다).
  기록의 덩어리마다 지금 파일에서 같은 줄 묶음을 cv_nodes의 블록 찾기로 찾는다. 타임라인의
  '남아 있음 / 일부만 남음 / 덮어써짐' 판정(cv_nodes.locate)과 같은 기준이다.
  1) 이후 쪽 블록('+'와 문맥 줄)이 그대로 있으면 '+' 줄마다 확정
  2) 아니면 추가 줄 블록이 그대로 있으면 확정
  3) 아니면 4자 이상 추가 줄 중 절반 이상이 지금 파일에 있을 때만, 각 줄을 편집 위치에서 가장 가까운
     같은 줄(앞뒤 공백 무시)에 붙이고 '추정'으로 표시한다. 절반 미만이면 덮어써진 것으로 보고 붙이지 않는다.
  줄 번호가 없는 옛 Codex 기록이거나 블록이 여러 곳과 일치하면 그 결과도 추정이다.
  확정 결과는 나중의 추정 결과에 덮이지 않는다.
- 시간 검사: Git이 '그 줄은 어떤 커밋 이후 바뀌지 않았다'고 하는데 그 커밋이 AI 기록보다 먼저면,
  AI가 그 줄을 쓴 것이 아니므로(같은 내용을 다시 썼을 뿐) 그 기록을 그 줄에 붙이지 않는다.
  커밋 시각은 committer-time(커밋이 실제로 만들어진 시각)을 쓴다.
"""
import os
import time

import cv_ailog
import cv_diff
import cv_git
import cv_nodes

FIXED_NOTE = "이름을 바꾼 파일은 옛 경로의 AI 기록을 따라가지 않습니다"
INDEXING_NOTE = "AI 기록 색인 중이라 일부 출처가 빠질 수 있습니다"


def _record_lines(record, current, stripped_where):
    """AI 기록 하나가 지금 파일에 남긴 줄: [(줄 색인(0부터), 추정 여부)]."""
    exact = record.get("exact", True)
    out = []
    for hunk in cv_diff.from_json_hunks(record["hunks"]):
        new_side = [(tag, text) for tag, text in hunk["lines"] if tag != "-"]
        plus = [k for k, (tag, _) in enumerate(new_side) if tag == "+"]
        if not plus:
            continue
        hint = (hunk["ns"] or 1) - 1
        matches = []
        pos = cv_nodes._find_block(current, [text for _, text in new_side], hint, matches)
        if pos is not None:
            guess = not exact or len(matches) > 1
            out += [(pos + k, guess) for k in plus]
            continue
        added = [new_side[k][1] for k in plus]
        matches = []
        pos = cv_nodes._find_block(current, added, hint, matches)
        if pos is not None:
            guess = not exact or len(matches) > 1
            out += [(pos + k, guess) for k in range(len(added))]
            continue
        meaningful = [(k, new_side[k][1].strip()) for k in plus if len(new_side[k][1].strip()) >= cv_nodes.MEANINGFUL]
        hits = [(k, text) for k, text in meaningful if text in stripped_where]
        if not meaningful or len(hits) * 2 < len(meaningful):
            continue
        for k, text in hits:
            target = hint + k  # 편집 당시 그 줄이 있던 위치
            out.append((min(stripped_where[text], key=lambda p: abs(p - target)), True))
    return out


def origins(root, rel, index, commits):
    """GET /api/origins 응답. rel은 지금 작업 파일 목록에 있는 경로여야 한다(서버가 확인한다)."""
    path = os.path.join(root, rel)
    try:
        with open(path, "rb") as f:
            _, binary = cv_diff.decode(f.read())
    except OSError:
        binary = False
    current = cv_nodes.CurrentFile(path)
    lines = current.lines or []
    indexing = index.status().get("state") == "running"
    result = {"path": rel, "lines": lines, "binary": binary, "indexing": indexing, "refs": [],
              "git": [], "gitLine": [], "ai": [], "aiGuess": [], "notes": []}
    if indexing:
        result["notes"].append(INDEXING_NOTE)
    result["notes"].append(FIXED_NOTE)
    if binary or current.lines is None:
        if binary:
            result["notes"].insert(0, "바이너리 파일이라 줄별 출처를 만들지 않습니다.")
        return result
    n = len(lines)
    info = {}  # 노드 id → refs 항목

    # -- Git 출처
    worktree = {"node": cv_git.WORKTREE_ID, "lane": "git", "kind": "worktree", "title": "커밋하지 않은 지금 작업",
                "time": int(time.time() * 1000), "inTimeline": True}
    by_sha = {c["sha"]: c for c in commits}
    git_node, git_line, git_time = [None] * n, [None] * n, [0] * n
    blamed = cv_git.blame(root, rel)
    if blamed is None:  # Git이 모르는 파일: 모든 줄이 지금 작업
        info[worktree["node"]] = worktree
        git_node = [worktree["node"]] * n
        git_line = list(range(1, n + 1))
    else:
        entries, commits_info = blamed
        for i, (sha, orig) in enumerate(entries[:n]):
            if sha is None:
                continue
            git_line[i] = orig
            if sha == cv_git.NOT_COMMITTED:
                info.setdefault(worktree["node"], worktree)
                git_node[i] = worktree["node"]
                continue
            node_id = "git:" + sha
            meta = commits_info.get(sha, {})
            if node_id not in info:
                commit = by_sha.get(sha)
                info[node_id] = {"node": node_id, "lane": "git", "kind": "commit",
                                 "title": commit["title"] if commit else meta.get("summary", ""),
                                 "time": commit["time"] if commit else meta.get("time", 0), "sha": sha,
                                 "root": commit["root"] if commit else bool(meta.get("boundary")),
                                 "inTimeline": commit is not None}
            git_node[i] = node_id
            git_time[i] = meta.get("ctime") or meta.get("time") or 0

    # -- AI 출처
    stripped_where = {}
    for i, line in enumerate(lines):
        stripped_where.setdefault(line.strip(), []).append(i)
    key = cv_ailog.path_key(cv_ailog.norm_path(path))
    records = []
    for group in index.groups(root):
        for r in group["records"]:
            if r["key"] == key and r["kind"] != "delete":
                records.append((r, group))
    records.sort(key=lambda item: item[0]["time"])
    ai_node, ai_guess = [None] * n, [False] * n
    for record, group in records:
        for pos, guess in _record_lines(record, current, stripped_where):
            if not 0 <= pos < n:
                continue
            # 시간 검사: 그 줄을 마지막으로 바꾼 커밋(시각은 초 단위라 1초 여유)이 이 기록보다 앞서면 이 기록이 쓴
            # 줄이 아니다. 덮어쓰기 전에 기록마다 거르므로, 앞의 맞는 기록이 나중의 틀린 기록 때문에 사라지지 않는다.
            if git_node[pos] and git_node[pos] != cv_git.WORKTREE_ID and git_time[pos] \
                    and git_time[pos] + 999 < record["time"]:
                continue
            if guess and ai_node[pos] is not None and not ai_guess[pos]:
                continue  # 확정 결과는 나중의 추정 결과에 덮이지 않는다
            if group["id"] not in info:
                info[group["id"]] = {"node": group["id"], "lane": group["lane"], "kind": "ai",
                                     "title": group["label"] or "(요청 문장을 찾지 못함)",
                                     "time": group["records"][0]["time"], "inTimeline": True}
            ai_node[pos], ai_guess[pos] = group["id"], guess

    # -- 실제로 쓰인 출처만 처음 나온 순서로 refs에 넣는다
    order = {}
    for i in range(n):
        for node in (git_node[i], ai_node[i]):
            if node and node not in order:
                order[node] = len(order)
                result["refs"].append(info[node])
    result["git"] = [order[g] if g else None for g in git_node]
    result["gitLine"] = git_line
    result["ai"] = [order[a] if a else None for a in ai_node]
    result["aiGuess"] = ai_guess
    return result

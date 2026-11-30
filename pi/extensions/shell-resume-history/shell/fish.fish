function __pi_shell_resume_history_setup
    if test "$PI_SHELL_RESUME_HISTORY_OWNER_PID" = "$fish_pid"; and test -d "$PI_SHELL_RESUME_HISTORY_DIR"
        return 0
    end

    set -l runtime_dir /tmp
    if set -q XDG_RUNTIME_DIR; and test -d "$XDG_RUNTIME_DIR"
        set runtime_dir "$XDG_RUNTIME_DIR"
    else if set -q TMPDIR; and test -d "$TMPDIR"
        set runtime_dir "$TMPDIR"
    end

    set -l inbox (command mktemp -d -- "$runtime_dir/pi-shell-resume-history.$fish_pid.XXXXXX")
    or return 1

    set -gx PI_SHELL_RESUME_HISTORY_DIR "$inbox"
    set -gx PI_SHELL_RESUME_HISTORY_OWNER_PID "$fish_pid"
end

function __pi_shell_resume_history_drain --on-event fish_prompt
    if test "$PI_SHELL_RESUME_HISTORY_OWNER_PID" != "$fish_pid"; or not test -d "$PI_SHELL_RESUME_HISTORY_DIR"
        return 0
    end

    for message in "$PI_SHELL_RESUME_HISTORY_DIR"/*.resume-paths
        set -l agent_dir
        set -l session_file
        if begin
                read --null agent_dir; and read --null session_file
            end <"$message"; and test -n "$agent_dir"; and test -n "$session_file"
            builtin history append -- "pi --agent-dir "(string escape -- "$agent_dir")" --session "(string escape -- "$session_file")
            or continue
        end
        command rm -f -- "$message"
    end
end

function __pi_shell_resume_history_cleanup --on-process-exit %self
    if test "$PI_SHELL_RESUME_HISTORY_OWNER_PID" = "$fish_pid"; and test -n "$PI_SHELL_RESUME_HISTORY_DIR"
        command rm -rf -- "$PI_SHELL_RESUME_HISTORY_DIR"
    end
end

if status is-interactive
    __pi_shell_resume_history_setup
end

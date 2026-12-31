"use strict";

globalThis.ChaosRollDiagnostics = (function () {
    var match = "";
    var previousWatch = 0;
    var nextReport = 0;
    var nextStall = 0;

    function sampleScheduler(start) {
        var previous = start;
        var count = 0;
        var attempts = 0;
        var longest = 0;
        function sample() {
            var now = Date.now();
            if (now > previous) {
                count++;
                longest = Math.max(longest, now - previous);
                previous = now;
            }
            if (++attempts < 48 && now - start < 750) {
                $.Schedule(0.001, sample);
            } else if (count > 0) {
                $.Msg("[DLCR_DIAG] ui_sample count=" + count + " elapsed_ms=" + (now - start) +
                    " max_gap_ms=" + longest);
            }
        }
        $.Schedule(0.001, sample);
    }

    function watch(api, now) {
        if (!api.connected()) {
            previousWatch = 0;
            return;
        }
        var id = api.get("matchId", "");
        if (id !== match && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
            match = id;
            $.Msg("[DLCR_DIAG] match=" + id);
        }
        // This is a late Panorama callback, not a frame-time estimate.
        var elapsed = previousWatch ? now - previousWatch : 0;
        previousWatch = now;
        if (elapsed >= 400 && now >= nextStall) {
            nextStall = now + 2000;
            $.Msg("[DLCR_DIAG] ui_stall_ms=" + elapsed);
        }
        if (!nextReport) nextReport = now + 5000;
        if (now < nextReport) return;
        nextReport = now + 30000;
        $.Msg("[DLCR_DIAG] report");
        try {
            $.DispatchEvent("CitadelConCommand", "engine_frametime_print_report");
            $.DispatchEvent("CitadelConCommand", "cl_net_printsummary");
        } catch (_) {
            $.Msg("[DLCR_DIAG] report_unavailable");
        }
        $.Schedule(1, function () {
            if (api.connected()) sampleScheduler(Date.now());
        });
    }

    return { watch: watch };
})();

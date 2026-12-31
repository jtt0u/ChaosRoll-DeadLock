"use strict";

(function () {
    var testedActions = {};
    var reportedReady = false;
    function actionFor(api, slot) {
        var row = api.get("actions", "").split(";")[slot - 1] || "";
        var parts = row.split("|");
        if (parts.length !== 3 || !/^[a-zA-Z0-9_]+$/.test(parts[0]) ||
            !/^\d{1,5}$/.test(parts[1])) return null;
        var bits = Number(parts[1]);
        return { name: parts[0], bits: bits, label: (bits & 1) === 0 ? "Unlock" : "Upgrade",
            enabled: parts[2] === "1" };
    }

    DWAddon.register({
        init: function (api) {
            for (var slot = 1; slot <= 4; slot++) {
                (function (index) {
                    api.onClick("Train" + index, function () {
                        var action = actionFor(api, index);
                        if (api.connected() && action && action.enabled) {
                            api.send("train", index, action.name, action.bits);
                        }
                    });
                })(slot);
            }
        },
        render: function (api) {
            var training = api.find("Training");
            if (!training) return;
            var visible = false;
            for (var slot = 1; slot <= 4; slot++) {
                var button = api.find("Train" + slot);
                if (!button) return;
                var action = actionFor(api, slot);
                button.visible = action !== null;
                button.enabled = action !== null && action.enabled;
                button.style.opacity = button.enabled ? "1" : "0.5";
                if (action) {
                    visible = true;
                    var label = action.label + " slot " + slot;
                    if (!action.enabled) {
                        label += action.label === "Unlock" ? " · requires an unlock" : " · requires ability points";
                    }
                    api.text("Text" + slot, label);
                }
            }
            training.style.visibility = api.connected() && visible ? "visible" : "collapse";
            if (!api.bool("audit", false) || !api.connected() || !visible) return;
            if (!reportedReady) {
                $.Msg("[ChaosRoll] Training panel visible");
                reportedReady = true;
            }
            for (var index = 1; index <= 4; index++) {
                var testAction = actionFor(api, index);
                if (!testAction || !testAction.enabled || testAction.bits > 1) continue;
                var key = index + "|" + testAction.name + "|" + testAction.bits;
                if (testedActions[key]) continue;
                testedActions[key] = true;
                $.Msg("[ChaosRoll] Training audit activating ", testAction.label, " slot ", index);
                $.DispatchEvent("DispatchPanelEvent", api.find("Train" + index), "onactivate");
            }
        }
    });
})();

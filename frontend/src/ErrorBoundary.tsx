import {t as tr,getLocale} from './i18n';
import React from "react";
import { describeError, diagnostics } from "./diagnostics";
export class ErrorBoundary extends React.Component<React.PropsWithChildren, {
    failed: boolean;
}> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    componentDidCatch(error: Error, info: React.ErrorInfo) {
        const detail = describeError(error);
        diagnostics.record({ event: "react.error", message: detail.message, stack: `${detail.stack ?? ""}\n${info.componentStack ?? ""}` });
    }
    render() {
        return this.state.failed ? <p role="alert">{tr("\u9875\u9762\u53D1\u751F\u9519\u8BEF\uFF0C\u8BF7\u5237\u65B0\u540E\u91CD\u8BD5\u3002")}</p> : this.props.children;
    }
}

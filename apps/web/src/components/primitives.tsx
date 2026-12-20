import type { ButtonHTMLAttributes, ReactNode } from 'react';
import styles from './ui.module.css';

function joinClasses(...parts: Array<string | undefined | false | null>): string {
  return parts.filter(Boolean).join(' ');
}

export interface PageHeaderProps {
  title: string;
  description?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  headingLevel?: 'h1' | 'h2';
  className?: string;
}

export function PageHeader({
  title,
  description,
  meta,
  actions,
  headingLevel = 'h1',
  className,
}: PageHeaderProps) {
  const Heading = headingLevel;

  return (
    <header className={joinClasses(styles.pageHeader, className)}>
      <div className={styles.pageHeaderBody}>
        {meta ? <div className={styles.pageHeaderMeta}>{meta}</div> : null}
        <Heading>{title}</Heading>
        {description ? <p className={styles.pageHeaderDescription}>{description}</p> : null}
      </div>
      {actions ? <div className={styles.pageHeaderActions}>{actions}</div> : null}
    </header>
  );
}

export interface SectionCardProps {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  headingLevel?: 'h2' | 'h3' | 'h4';
  busy?: boolean;
  ariaLabel?: string;
  className?: string;
  children: ReactNode;
}

export function SectionCard({
  title,
  description,
  actions,
  headingLevel = 'h2',
  busy,
  ariaLabel,
  className,
  children,
}: SectionCardProps) {
  const Heading = headingLevel;
  const hasHeader = Boolean(title || description || actions);

  return (
    <section
      className={joinClasses(styles.sectionCard, className)}
      aria-busy={busy ? true : undefined}
      aria-label={ariaLabel}
    >
      {hasHeader ? (
        <div className={styles.sectionHeader}>
          <div className={styles.sectionHeaderText}>
            {title ? <Heading>{title}</Heading> : null}
            {description ? <p className={styles.sectionDescription}>{description}</p> : null}
          </div>
          {actions ? <div className={styles.sectionActions}>{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export interface DataListProps {
  children: ReactNode;
  ariaLabel?: string;
  className?: string;
  scrollable?: boolean;
  maxHeight?: number;
}

export function DataList({
  children,
  ariaLabel,
  className,
  scrollable = false,
  maxHeight,
}: DataListProps) {
  return (
    <div
      className={joinClasses(
        styles.dataList,
        scrollable || maxHeight ? styles.dataListScrollable : undefined,
        className,
      )}
      aria-label={ariaLabel}
      style={maxHeight ? { maxHeight } : undefined}
    >
      {children}
    </div>
  );
}

export interface DataListItemProps {
  children: ReactNode;
  active?: boolean;
  busy?: boolean;
  as?: 'div' | 'article' | 'li';
  className?: string;
}

export function DataListItem({
  children,
  active = false,
  busy = false,
  as = 'div',
  className,
}: DataListItemProps) {
  const Tag = as;

  return (
    <Tag
      className={joinClasses(
        styles.dataListItem,
        active ? styles.dataListItemActive : undefined,
        className,
      )}
      data-active={active ? 'true' : undefined}
      aria-busy={busy ? true : undefined}
    >
      {children}
    </Tag>
  );
}

export interface DataTableColumn {
  key: string;
  header: ReactNode;
  align?: 'left' | 'right';
}

export interface DataTableProps {
  caption?: string;
  captionHidden?: boolean;
  columns: DataTableColumn[];
  rows?: ReactNode;
  children?: ReactNode;
  ariaLabel?: string;
  className?: string;
}

export function DataTable({
  caption,
  captionHidden = true,
  columns,
  rows,
  children,
  ariaLabel,
  className,
}: DataTableProps) {
  return (
    <div className={joinClasses(styles.tableWrap, className)}>
      <table className={styles.table} aria-label={ariaLabel}>
        {caption ? (
          <caption className={captionHidden ? 'sr-only' : styles.tableCaption}>{caption}</caption>
        ) : null}
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={column.align === 'right' ? styles.alignRight : undefined}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{rows ?? children}</tbody>
      </table>
    </div>
  );
}

export type FieldControlKind = 'input' | 'select' | 'textarea';

export function fieldControlClassName(
  kind: FieldControlKind = 'input',
  className?: string,
): string {
  const baseClass =
    kind === 'select' ? styles.select : kind === 'textarea' ? styles.textarea : styles.input;
  return joinClasses(baseClass, className);
}

export function inputClassName(className?: string): string {
  return fieldControlClassName('input', className);
}

export function selectClassName(className?: string): string {
  return fieldControlClassName('select', className);
}

export function textareaClassName(className?: string): string {
  return fieldControlClassName('textarea', className);
}

export function checkboxLabelClassName(className?: string): string {
  return joinClasses(styles.checkboxLabel, className);
}

export interface FormFieldProps {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  className?: string;
  children: ReactNode;
}

export function FormField({
  id,
  label,
  hint,
  error,
  required = false,
  className,
  children,
}: FormFieldProps) {
  return (
    <div className={joinClasses(styles.formField, className)}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
        {required ? (
          <span className={styles.fieldRequired} aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      {children}
      {hint ? <p className={styles.fieldHint}>{hint}</p> : null}
      {error ? (
        <p className={styles.fieldError} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface FormFieldGroupProps {
  legend: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function FormFieldGroup({
  legend,
  hint,
  error,
  actions,
  className,
  children,
}: FormFieldGroupProps) {
  return (
    <fieldset className={joinClasses(styles.formFieldGroup, className)}>
      <div className={styles.formFieldGroupLegendRow}>
        <legend className={styles.formFieldGroupLegend}>{legend}</legend>
        {actions ? <div className={styles.row}>{actions}</div> : null}
      </div>
      {hint ? <p className={styles.fieldHint}>{hint}</p> : null}
      {children}
      {error ? (
        <p className={styles.fieldError} role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

export type ButtonVariant = 'primary' | 'secondary' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonClassNameOptions {
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
}

export function buttonClassName({
  variant = 'secondary',
  size = 'md',
  className,
}: ButtonClassNameOptions = {}): string {
  const variantClass =
    variant === 'primary'
      ? styles.btnPrimary
      : variant === 'danger'
        ? styles.btnDanger
        : styles.btnSecondary;
  const sizeClass = size === 'sm' ? styles.btnSm : undefined;
  return joinClasses(styles.btn, variantClass, sizeClass, className);
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button type={type} className={buttonClassName({ variant, size, className })} {...rest}>
      {children}
    </button>
  );
}

export type BadgeVariant = 'neutral' | 'ok' | 'warn' | 'error' | 'accent';

export interface BadgeProps {
  variant?: BadgeVariant;
  className?: string;
  children: ReactNode;
}

export function Badge({ variant = 'neutral', className, children }: BadgeProps) {
  const variantClass =
    variant === 'ok'
      ? styles.badgeOk
      : variant === 'warn'
        ? styles.badgeWarn
        : variant === 'error'
          ? styles.badgeError
          : variant === 'accent'
            ? styles.badgeAccent
            : undefined;

  return <span className={joinClasses(styles.badge, variantClass, className)}>{children}</span>;
}

export type StateNoticeVariant = 'info' | 'warn' | 'error' | 'ok' | 'empty' | 'loading';

export interface StateNoticeProps {
  variant: StateNoticeVariant;
  title?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  ariaLabel?: string;
  live?: boolean;
  className?: string;
}

export function StateNotice({
  variant,
  title,
  children,
  actions,
  ariaLabel,
  live = false,
  className,
}: StateNoticeProps) {
  const variantClass =
    variant === 'error'
      ? styles.noticeError
      : variant === 'warn'
        ? styles.noticeWarn
        : variant === 'ok'
          ? styles.noticeOk
          : variant === 'empty'
            ? styles.noticeEmpty
            : variant === 'loading'
              ? styles.noticeLoading
              : styles.noticeInfo;

  const role =
    variant === 'error'
      ? 'alert'
      : variant === 'loading' || variant === 'info' || variant === 'warn' || variant === 'ok'
        ? 'status'
        : undefined;

  const ariaLive =
    variant === 'error'
      ? undefined
      : live && (variant === 'info' || variant === 'warn' || variant === 'ok')
        ? 'polite'
        : undefined;

  return (
    <div
      className={joinClasses(styles.notice, variantClass, className)}
      role={role}
      aria-live={ariaLive}
      aria-busy={variant === 'loading' ? true : undefined}
      aria-label={ariaLabel}
    >
      {title || actions ? (
        <div className={styles.noticeHeader}>
          {title ? <strong className={styles.noticeTitle}>{title}</strong> : <span />}
          {actions ? <div className={styles.noticeActions}>{actions}</div> : null}
        </div>
      ) : null}
      <div className={styles.noticeBody}>{children}</div>
    </div>
  );
}

export interface TabBarItem {
  id: string;
  buttonId?: string;
  label: string;
  controlsId?: string;
}

export interface TabBarProps {
  ariaLabel: string;
  tabs: TabBarItem[];
  activeTabId: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
  className?: string;
}

export function TabBar({
  ariaLabel,
  tabs,
  activeTabId,
  onSelect,
  disabled = false,
  className,
}: TabBarProps) {
  return (
    <div className={joinClasses(styles.tabBar, className)} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab) => {
        const selected = activeTabId === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={tab.buttonId ?? `tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={tab.controlsId}
            className={styles.tabButton}
            disabled={disabled}
            onClick={() => onSelect(tab.id)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export interface CodeBlockProps {
  children: ReactNode;
  ariaLabel?: string;
  maxHeight?: number;
  className?: string;
}

export function CodeBlock({ children, ariaLabel, maxHeight, className }: CodeBlockProps) {
  return (
    <pre
      className={joinClasses(styles.codeBlock, className)}
      aria-label={ariaLabel}
      style={maxHeight ? { maxHeight } : undefined}
    >
      {children}
    </pre>
  );
}

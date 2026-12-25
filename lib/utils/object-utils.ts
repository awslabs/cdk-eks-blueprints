import { KubernetesVersion } from "aws-cdk-lib/aws-eks";
import { cloneDeepWith, isPlainObject } from 'lodash';
import {Construct} from "constructs";
import * as nutil from 'node:util/types';

export const setPath = (obj : any, path: string, val: any) => { 
    const keys = path.split('.');
    const lastKey = keys.pop()!;
    const lastObj = keys.reduce((obj, key) => 
        obj[key] = obj[key] || {}, 
        obj); 
    lastObj[lastKey] = val;
};

/**
 * Reads the value at a dot-separated path.
 * @param obj
 * @param path dot-separated path, e.g. "controller.service.targetPorts.https"
 * @returns the value, or undefined when any part of the path is missing
 */
export const getPath = (obj: any, path: string): any => {
    return path.split('.').reduce((current, key) =>
        current !== null && typeof current === 'object' ? current[key] : undefined,
        obj);
};

/**
 * Sets the value at a dot-separated path, keeping what is already there when both sides are objects:
 * the keys of the new value are then copied onto the existing object instead of replacing it.
 * @param obj
 * @param path dot-separated path
 * @param val
 */
export const mergePath = (obj: any, path: string, val: any) => {
    const current = getPath(obj, path);
    if (isPlainObject(current) && isPlainObject(val)) {
        Object.assign(current, val);
    } else {
        setPath(obj, path, val);
    }
};

/**
 * Flattens a nested object to a single level, keyed by dot-separated paths with array items in brackets,
 * e.g. { a: { b: [ { c: 1 } ] } } becomes { "a.b[0].c": 1 }.
 * Empty objects and empty arrays are kept as values.
 * @param obj
 * @returns a new object with one entry per leaf value
 */
export function flattenPaths(obj: any): Record<string, any> {
    const result: Record<string, any> = {};
    const isNested = (value: any) => Array.isArray(value)
        ? value.length > 0
        : Object.prototype.toString.call(value) === '[object Object]' && Object.keys(value).length > 0;
    const visit = (current: any, prefix: string) => {
        const isArray = Array.isArray(current);
        Object.keys(current).forEach(key => {
            const path = isArray ? `${prefix}[${key}]` : (prefix ? `${prefix}.${key}` : key);
            if (isNested(current[key])) {
                visit(current[key], path);
            } else {
                result[path] = current[key];
            }
        });
    };
    visit(obj, '');
    return result;
}

/**
 * Creates a deep clone of an object, retaining types. 
 * @param source 
 * @param resolveFn if passed, this function can perform transformation (e.g. resolve proxies)
 * @returns 
 */
export function cloneDeep<T>(source: T, resolveFn?: (arg: any) => any ): T {
    return cloneDeepWith(source, (value) => {
        if (
          value &&
          (value instanceof KubernetesVersion ||
           (Construct.isConstruct(value)) || // checks for ManagedPolicyReference
            nutil.isProxy(value))
        ) {
          return resolveFn ? resolveFn(value) : value;
        }
        return undefined;
    });
}

export type Writeable<T> = { -readonly [P in keyof T]: T[P] };

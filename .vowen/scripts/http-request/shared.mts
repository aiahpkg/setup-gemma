import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
export const getCrypto = () => crypto
export const getFs = () => fs
export const getHttp = () => http
export const getHttps = () => https

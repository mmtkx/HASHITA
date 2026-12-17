//! libmpv 属性读写与事件属性值解码。
//!
//! 所有类型转换集中在安全函数内，`mpv_free` / `mpv_free_node_contents` 的释放责任与调用方隔离。

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;

use super::ffi::{
    MpvApi, MpvByteArray, MpvCallError, MpvNode, MpvNodeData, MpvNodeList, RawMpvHandle,
    RawProperty, MPV_FORMAT_BYTE_ARRAY, MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_INT64,
    MPV_FORMAT_NODE, MPV_FORMAT_NODE_ARRAY, MPV_FORMAT_NODE_MAP, MPV_FORMAT_NONE,
    MPV_FORMAT_STRING,
};

/// 把 mpv_node 转成拥有所有权的树，避免事件/查询结果在下次调用后失效。
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum NodeValue {
    None,
    Bool(bool),
    Int(i64),
    Double(f64),
    Str(String),
    Array(Vec<NodeValue>),
    Map(Vec<(String, NodeValue)>),
    ByteArray,
}

impl NodeValue {
    pub(crate) fn get(&self, key: &str) -> Option<&NodeValue> {
        match self {
            NodeValue::Map(entries) => entries.iter().find_map(|(k, v)| (k == key).then_some(v)),
            _ => None,
        }
    }

    pub(crate) fn as_i64(&self) -> Option<i64> {
        match self {
            NodeValue::Int(v) => Some(*v),
            NodeValue::Double(v) => Some(*v as i64),
            _ => None,
        }
    }

    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            NodeValue::Str(v) => Some(v.as_str()),
            _ => None,
        }
    }

    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            NodeValue::Bool(v) => Some(*v),
            NodeValue::Int(v) => Some(*v != 0),
            _ => None,
        }
    }

    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            NodeValue::Double(v) => Some(*v),
            NodeValue::Int(v) => Some(*v as f64),
            _ => None,
        }
    }
}

/// SAFETY: `node` 必须指向 libmpv 返回的有效 `mpv_node`（或测试构造的同构树），深度受限防止异常递归。
unsafe fn node_to_value(node: *const MpvNode, depth: u8) -> NodeValue {
    if node.is_null() || depth > 16 {
        return NodeValue::None;
    }
    // SAFETY: 指针对齐与有效性由调用方保证。
    let node = unsafe { &*node };
    match node.format {
        MPV_FORMAT_STRING => {
            let p = unsafe { node.u.string };
            if p.is_null() {
                NodeValue::None
            } else {
                NodeValue::Str(unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned())
            }
        }
        MPV_FORMAT_FLAG => NodeValue::Bool(unsafe { node.u.flag } != 0),
        MPV_FORMAT_INT64 => NodeValue::Int(unsafe { node.u.int64 }),
        MPV_FORMAT_DOUBLE => NodeValue::Double(unsafe { node.u.double_ }),
        MPV_FORMAT_NODE_ARRAY | MPV_FORMAT_NODE_MAP => {
            let list = unsafe { node.u.list };
            if list.is_null() {
                return if node.format == MPV_FORMAT_NODE_MAP {
                    NodeValue::Map(Vec::new())
                } else {
                    NodeValue::Array(Vec::new())
                };
            }
            // SAFETY: libmpv 保证 list 指向有效 mpv_node_list。
            let list = unsafe { &*list };
            if list.num <= 0 || list.values.is_null() {
                return if node.format == MPV_FORMAT_NODE_MAP {
                    NodeValue::Map(Vec::new())
                } else {
                    NodeValue::Array(Vec::new())
                };
            }
            let count = list.num as usize;
            if node.format == MPV_FORMAT_NODE_MAP {
                let mut out = Vec::with_capacity(count);
                for index in 0..count {
                    // SAFETY: 索引在 num 范围内，values 有效；MPV_FORMAT_NODE_MAP 时 keys 也有效。
                    let value = unsafe { node_to_value(list.values.add(index), depth + 1) };
                    let key_ptr = if list.keys.is_null() {
                        ptr::null_mut()
                    } else {
                        unsafe { *list.keys.add(index) }
                    };
                    let key = if key_ptr.is_null() {
                        String::new()
                    } else {
                        unsafe { CStr::from_ptr(key_ptr) }
                            .to_string_lossy()
                            .into_owned()
                    };
                    out.push((key, value));
                }
                NodeValue::Map(out)
            } else {
                let mut out = Vec::with_capacity(count);
                for index in 0..count {
                    // SAFETY: 索引在 num 范围内，values 有效。
                    out.push(unsafe { node_to_value(list.values.add(index), depth + 1) });
                }
                NodeValue::Array(out)
            }
        }
        MPV_FORMAT_BYTE_ARRAY => NodeValue::ByteArray,
        _ => NodeValue::None,
    }
}

pub(crate) fn get_string(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
) -> std::result::Result<Option<String>, MpvCallError> {
    let mut value: *mut c_char = ptr::null_mut();
    api.get_property_raw(
        handle,
        name,
        MPV_FORMAT_STRING,
        &mut value as *mut *mut c_char as *mut c_void,
    )?;
    if value.is_null() {
        return Ok(None);
    }
    // SAFETY: libmpv 返回以 NUL 结尾的字符串，由 mpv_free 释放。
    let text = unsafe { CStr::from_ptr(value) }
        .to_string_lossy()
        .into_owned();
    api.free(value as *mut c_void);
    Ok(Some(text))
}

pub(crate) fn get_flag(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
) -> std::result::Result<Option<bool>, MpvCallError> {
    let mut value: c_int = 0;
    api.get_property_raw(
        handle,
        name,
        MPV_FORMAT_FLAG,
        &mut value as *mut c_int as *mut c_void,
    )?;
    Ok(Some(value != 0))
}

pub(crate) fn get_double(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
) -> std::result::Result<Option<f64>, MpvCallError> {
    let mut value = 0.0_f64;
    api.get_property_raw(
        handle,
        name,
        MPV_FORMAT_DOUBLE,
        &mut value as *mut f64 as *mut c_void,
    )?;
    Ok(Some(value))
}

pub(crate) fn get_node(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
) -> std::result::Result<NodeValue, MpvCallError> {
    let mut node = MpvNode {
        u: MpvNodeData { int64: 0 },
        format: MPV_FORMAT_NONE,
    };
    api.get_property_raw(
        handle,
        name,
        MPV_FORMAT_NODE,
        &mut node as *mut MpvNode as *mut c_void,
    )?;
    // SAFETY: api.get_property_raw(NODE) 成功后 node 为有效节点树。
    let value = unsafe { node_to_value(&node, 0) };
    api.free_node_contents(&mut node);
    Ok(value)
}

pub(crate) fn set_flag(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
    value: bool,
) -> std::result::Result<(), MpvCallError> {
    let mut flag: c_int = if value { 1 } else { 0 };
    api.set_property_raw(
        handle,
        name,
        MPV_FORMAT_FLAG,
        &mut flag as *mut c_int as *mut c_void,
    )
}

pub(crate) fn set_double(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
    value: f64,
) -> std::result::Result<(), MpvCallError> {
    let mut number = value;
    api.set_property_raw(
        handle,
        name,
        MPV_FORMAT_DOUBLE,
        &mut number as *mut f64 as *mut c_void,
    )
}

pub(crate) fn set_string(
    api: &MpvApi,
    handle: RawMpvHandle,
    name: &str,
    value: &str,
) -> std::result::Result<(), MpvCallError> {
    let cvalue = CString::new(value).map_err(|_| MpvCallError::invalid("属性值包含 NUL"))?;
    let mut ptr = cvalue.as_ptr();
    api.set_property_raw(
        handle,
        name,
        MPV_FORMAT_STRING,
        &mut ptr as *mut *const c_char as *mut c_void,
    )
}

// ---- 事件内属性值（mpv_event_property.data）解码 ----

pub(crate) fn property_flag(prop: &RawProperty) -> Option<bool> {
    if prop.format != MPV_FORMAT_FLAG || prop.data.is_null() {
        return None;
    }
    // SAFETY: 格式为 FLAG 时 data 指向 int。
    let value = unsafe { *(prop.data as *const c_int) };
    Some(value != 0)
}

pub(crate) fn property_double(prop: &RawProperty) -> Option<f64> {
    if prop.format != MPV_FORMAT_DOUBLE || prop.data.is_null() {
        return None;
    }
    // SAFETY: 格式为 DOUBLE 时 data 指向 double。
    Some(unsafe { *(prop.data as *const f64) })
}

pub(crate) fn property_string(prop: &RawProperty) -> Option<String> {
    if prop.format != MPV_FORMAT_STRING || prop.data.is_null() {
        return None;
    }
    // SAFETY: 格式为 STRING 时 data 指向 char* 变量，字符串归 mpv 所有、事件后失效，这里立刻复制。
    unsafe {
        let value = *(prop.data as *const *const c_char);
        if value.is_null() {
            None
        } else {
            Some(CStr::from_ptr(value).to_string_lossy().into_owned())
        }
    }
}

pub(crate) fn property_node(prop: &RawProperty) -> NodeValue {
    if prop.format != MPV_FORMAT_NODE || prop.data.is_null() {
        return NodeValue::None;
    }
    // SAFETY: 格式为 NODE 时 data 指向 mpv_node，在下一次 wait_event 前有效，立即复制整棵树。
    unsafe { node_to_value(prop.data as *const MpvNode, 0) }
}

// 让 dead_code 检查看到 FFI 结构体里的对齐占位类型被引用（MpvNodeList 指针出现在 union 中）。
#[allow(dead_code)]
fn _abi_types_used(_: *const MpvNodeList, _: *const MpvByteArray) {}

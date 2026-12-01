/* eslint-disable react-hooks/use-memo, react-hooks/exhaustive-deps */
import { AlertsManagerContext } from '@dhis2/app-service-alerts'
import { useDataQuery } from '@dhis2/app-service-data'
import postRobot from 'post-robot'
import React, {
    ReactEventHandler,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react'
import PluginError from './PluginError'

export type PluginProps = {
    /** URL to provide to iframe `src` */
    pluginSource?: string
    /**
     * Short name of the target app/plugin to load -- its plugin launch URL
     * will be found from the instance's app list (`/api/apps`)
     */
    pluginShortName?: string
    /**
     * A defined height to used for the iframe. By default, the iframe will
     * resize to its content's height
     */
    height?: string | number
    /**
     * A defined width to use on the iframe. By default, `100%` is used to
     * approximate the styles of a normal block element
     */
    width?: string | number
    /**
     * Styles can be applied with className. Sizing styles will take precedence
     * over `width` and `height` props.
     *
     * **Note:** If using default width and you want to add margins, you will
     * probably want to wrap this `Plugin` in a `div` with the margin styles
     * instead to achieve the `width: auto` behavior of a normal block element
     */
    className?: string
    /**
     * Set this if you want the width of the iframe to be driven by the
     * contents inside the plugin.
     *
     * The value provided here will be used as the `width` of a `div` wrapping
     * the plugin contents, which will be watched with a resize observer to
     * update the size of the iframe according to the plugin content width.
     *
     * Therefore, **`'max-content'`** is probably the value you want to use.
     * `'fit-content'` or `'min-content'` may also work, depending on your use
     * case.
     */
    clientWidth?: string | number
    /** Event callback that will be called during the iframe's Load event */
    onLoad?: ReactEventHandler<HTMLIFrameElement>
    /**
     * Called when the plugin hits its error boundary. It is sent to the
     * plugin, where the app-platform plugin wrapper calls it; it is not
     * passed on to the plugin's own component
     */
    onError?: (error: unknown) => void
    /**
     * If `true`, alerts raised by the plugin are shown inside the iframe
     * instead of by this app. Defaults to `false`; like `onError`, it is
     * handled by the plugin wrapper and not passed on to the plugin component
     */
    showAlertsInPlugin?: boolean
}

/**
 * Props for the `Plugin` component: the props above plus any custom props,
 * which are sent to the plugin. Pass the plugin's props type as the type
 * argument to have them type-checked, e.g.
 * `<Plugin<MyPluginProps> pluginShortName="my-plugin" value={value} />`
 */
export type PluginComponentProps<
    TPluginProps extends Record<string, unknown> = Record<string, unknown>,
> = PluginProps & TPluginProps

const appsInfoQuery = {
    apps: {
        resource: 'apps',
    },
}

// sample logic subject to change depending on actual endpoint details
const getPluginEntryPoint = ({
    apps,
    appShortName,
}: {
    apps: any
    appShortName?: string
}): string => {
    return apps.find(
        ({ short_name }: { short_name: string }) =>
            short_name && short_name === appShortName
    )?.pluginLaunchUrl
}

export const Plugin = <
    TPluginProps extends Record<string, unknown> = Record<string, unknown>,
>({
    pluginSource,
    pluginShortName,
    onLoad,
    height,
    width,
    className,
    clientWidth,
    ...propsToPassNonMemoized
}: PluginComponentProps<TPluginProps>): JSX.Element => {
    const iframeRef = useRef<HTMLIFrameElement>(null)

    const { add: alertsAdd } = useContext(AlertsManagerContext)

    const { data } = useDataQuery(appsInfoQuery)
    const pluginEntryPoint =
        pluginSource ??
        getPluginEntryPoint({
            apps: data?.apps || [],
            appShortName: pluginShortName,
        })

    const [inErrorState, setInErrorState] = useState<boolean>(false)
    // These are height and width values to be set by callbacks passed to the
    // plugin (these default sizes will be quickly overwritten by the plugin).
    // In order to behave like a normal block element, by default, the height
    // will be set by plugin contents, and this state will be used
    const [resizedHeight, setPluginHeight] = useState<number>(150)
    // ...and by default, plugin width will be defined by the container
    // (width = 100%), so this state won't be used unless the `clientWidth`
    // prop is used to have plugin width defined by plugin contents
    const [resizedWidth, setPluginWidth] = useState<number>(500)

    // since we do not know what props are passed, the dependency array has to be keys of whatever is standard prop
    // we exclude height/width from memoization to avoid updates for these properties
    const memoizedPropsToPass = useMemo(
        () => propsToPassNonMemoized,
        [
            ...Object.keys(propsToPassNonMemoized)
                .sort()
                .map((k) => (propsToPassNonMemoized as any)[k]),
        ]
    )

    // Used to track changes to the plugin source
    const prevEntryPointRef = useRef(pluginEntryPoint)
    // Becomes `true` when we get the first message from a plugin, so we know
    // it's ready to send messages to
    const communicationReceivedRef = useRef(false)

    // If plugin source changes, reset communicationReceived so new listeners
    // can be set up on the new window. This also helps avoid sending prop
    // updates meant for the new window to the old one
    useEffect(() => {
        if (pluginEntryPoint !== prevEntryPointRef.current) {
            communicationReceivedRef.current = false
            prevEntryPointRef.current = pluginEntryPoint
        }
    }, [pluginEntryPoint])

    // Tracking these as booleans means they can be used as dependencies for
    // the useEffect to update props without triggering updates everytime their
    // string/number value changes
    const heightIsContentDriven = !height
    const widthIsContentDriven = !width && clientWidth

    // Set up communication listeners: if we haven't gotten a message from the
    // plugin, set up a listener for its request for initial props. If we have
    // received communication from the plugin, then on any props update, we can
    // send them to the plugin
    useEffect(() => {
        if (!iframeRef.current) {
            return
        }

        const iframeProps = {
            ...memoizedPropsToPass,
            alertsAdd,
            // If a dimension is either specified or container-driven,
            // don't send a resize callback to the plugin. The plugin can
            // use the presence or absence of these callbacks to determine
            // how to handle sizing inside
            setPluginHeight: heightIsContentDriven ? setPluginHeight : null,
            setPluginWidth: widthIsContentDriven ? setPluginWidth : null,
            setInErrorState,
            clientWidth,
        }

        // If iframe has not sent initial request, set up a listener
        // (this will still be set up if plugin needs to reload)
        if (!communicationReceivedRef.current && !inErrorState) {
            const listener = postRobot.on(
                'getPropsFromParent',
                // listen for messages coming only from the iframe rendered by this component
                { window: iframeRef.current.contentWindow },
                (): any => {
                    communicationReceivedRef.current = true
                    return iframeProps
                }
            )
            return () => listener.cancel()
        }

        // If iframe has sent initial request, send new props
        if (
            communicationReceivedRef.current &&
            iframeRef.current.contentWindow &&
            !inErrorState
        ) {
            postRobot
                .send(iframeRef.current.contentWindow, 'updated', iframeProps)
                .catch((err) => {
                    // log postRobot errors, but do not bubble them up
                    console.error(err)
                })
        }
    }, [
        memoizedPropsToPass,
        inErrorState,
        alertsAdd,
        heightIsContentDriven,
        widthIsContentDriven,
        clientWidth,
    ])

    if (data && !pluginEntryPoint) {
        return (
            <PluginError
                missingEntryPoint={true}
                appShortName={pluginShortName}
            />
        )
    }

    if (!pluginEntryPoint) {
        return <></>
    }

    return (
        <iframe
            ref={iframeRef}
            src={pluginEntryPoint}
            // Styles can be added via className. Sizing styles will take
            // precedence over the `width` and `height` props
            className={className}
            // If clientWidth is set, then we want width to be set by plugin
            // (resizedWidth). Thereafter, if a width is specified, use that
            // Otherwise, use a specified width, or 100% by default
            width={clientWidth ? resizedWidth : (width ?? '100%')}
            height={height ?? resizedHeight}
            style={{ border: 'none' }}
            onLoad={onLoad}
        />
    )
}
